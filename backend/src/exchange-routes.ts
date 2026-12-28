import { Router } from "express";
import { prisma, redis, queue } from "./db";
import { orderSchema, onrampSchema, depositSchema } from "./schema";
import { authMiddleware, validation, rateLimit } from "./middleware/middleware";
import { idempotencyScript } from "./idempotency";

const router = Router();

router.use(authMiddleware);

router.post("/deposit", rateLimit, validation(depositSchema), async (req, res) => {

    const userId = req.userId as string;
    const { stockSymbol, quantity } = req.body;

    const idempotencyKey = req.get("Idempotency-Key");

    if (!idempotencyKey?.trim()) {
        return res.status(400).json({
            message: "Idempotency-Key is required"
        })
    }

    const idemKey = `idem:${userId}:deposit:${idempotencyKey}`;

    const balanceKey = `balance:${userId}`;

    const fingerprint = `${stockSymbol}:${quantity}`;

    const stock = await prisma.stock.findUnique({
        where: {
            symbol: stockSymbol
        }
    })

    if (!stock) {
        return res.status(404).json({
            message: "stock not found"
        })
    }

    const result = await redis.eval(
        idempotencyScript,
        2,
        idemKey,
        balanceKey,
        fingerprint,
        stockSymbol,
        quantity
    );

    if (result === -1) {
        return res.status(409).json({
            message: "Idempotency key already used with different request data"
        });
    }

    return res.status(200).json({
        message: result === 0 ? "Shares already deposited" : `shares depoisted sucessful`
    });


})


router.post("/onramp", rateLimit, validation(onrampSchema), async (req, res) => {

    const userId = req.userId as string;
    const { amount, currency } = req.body;

    const idempotencyKey = req.get("Idempotency-Key");

    if (!idempotencyKey?.trim()) {
        return res.status(400).json({
            message: "Idempotency-Key is required"
        })
    }

    const idemKey = `idem:${userId}:onramp:${idempotencyKey}`;

    const balanceKey = `balance:${userId}`;

    const fingerprint = `${currency}:${amount}`;

    const result = await redis.eval(
        idempotencyScript,
        2,
        idemKey,
        balanceKey,
        fingerprint,
        currency,
        amount
    );

    if (result === -1) {
        return res.status(409).json({
            message: "Idempotency key already used with different request data"
        });
    }


    res.status(200).json({
       message: result === 0 ? "Deposit already processed" : `We have added ${amount} in your ${currency} wallet`
    });
});


router.post("/order", rateLimit, validation(orderSchema), async (req, res) => {
    const userId = req.userId as string;
    const { stockSymbol, type, side, price, quantity } = req.body;

    const stock = await prisma.stock.findUnique({
        where: { symbol: stockSymbol }
    });

    if (!stock) {
        return res.status(404).json({ message: "Stock not found" });
    }

    const asset = side === "BUY" ? "INR" : stockSymbol;
    const requiredAmount = side === "BUY" ? price * quantity : quantity;
    const availableBalance = Number(await redis.hget(`balance:${userId}`, asset) || 0);

    if (!Number.isSafeInteger(availableBalance) || availableBalance < requiredAmount) {
        return res.status(400).json({ message: `Insufficient ${asset} balance` });
    }

    const newOrder = await prisma.order.create({
        data: {
            stockId: stock.id,
            userId,
            symbol: stockSymbol,
            side,
            type,
            price,
            quantity,
            status: "PENDING",
            filledQty: 0
        }
    });

    try {
        await queue.add("process-order", {
            orderId: newOrder.id,
            userId,
            symbol: stockSymbol,
            side,
            type,
            price,
            quantity
        }, { jobId: newOrder.id });

    } catch (err) {
        console.error("Order queue error:", err);

        return res.status(503).json({
            message: "Order submission could not be confirmed",
            orderId: newOrder.id
        });
    }

    res.status(202).json({
        message: "Order received, processing in background",
        orderId: newOrder.id
    });
});


router.delete("/order/:orderId", rateLimit, async (req, res) => {
    const userId = req.userId as string;
    const orderId = req.params.orderId as string;

    const order = await prisma.order.findUnique({
        where: { id: orderId }
    });

    if (!order) {
        return res.status(404).json({ message: "Order not found" });
    }

    if (order.userId !== userId) {
        return res.status(403).json({ message: "You do not own this order" });
    }

    if (order.status === "CANCELLED") {
        return res.status(200).json({ message: "Order already cancelled" });
    }

    if (order.status !== "OPEN" && order.status !== "PARTIALLY_FILLED") {
        return res.status(400).json({
            message: `Cannot cancel order with status ${order.status}`
        });
    }

    try {
        await queue.add("cancel-order", { orderId, userId });

    } catch (err) {
        console.error("Cancellation queue error:", err);

        return res.status(503).json({
            message: "Cancellation submission could not be confirmed",
            orderId
        });
    }

    res.status(202).json({
        message: "Cancellation request received",
        orderId
    });
});


router.get("/depth/:symbol", async (req, res) => {
    const symbol = req.params.symbol;

    const bids = await redis.zrevrange(`orderBook:${symbol}:bids`, 0, 4, "WITHSCORES");
    const asks = await redis.zrange(`orderBook:${symbol}:asks`, 0, 4, "WITHSCORES");

    function formatBook(arr: string[]) {
        const result = [];

        for (let i = 0; i < arr.length; i += 2) {
            const member = arr[i]!;
            const orderId = member.slice(member.indexOf(":") + 1);
            const price = Number(arr[i + 1]);

            result.push({ orderId, price });
        }

        return result;
    }

    res.status(200).json({
        symbol,
        bids: formatBook(bids),
        asks: formatBook(asks)
    });
});


router.get("/orders", async (req, res) => {
    const userId = req.userId as string;

    const orders = await prisma.order.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" }
    });

    res.status(200).json({ orders });
});


router.get("/fills", async (req, res) => {
    const userId = req.userId as string;

    const fills = await prisma.fill.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" }
    });

    res.status(200).json({ fills });
});


router.get("/balance", async (req, res) => {
    const userId = req.userId as string;

    const balance = await redis.hgetall(`balance:${userId}`);

    res.status(200).json({ balance });
});

export default router;

