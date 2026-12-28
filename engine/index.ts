import "dotenv/config";
import Redis from "ioredis";
import { Worker } from "bullmq";
import { z } from "zod";
import { PrismaClient } from "../packages/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

const redis = new Redis(process.env.REDIS_URL || "redis://localhost:6379", {
    maxRetriesPerRequest: null
});

const prisma = new PrismaClient({
    adapter: new PrismaPg({
        connectionString: process.env.DIRECT_URL
    }),
    transactionOptions: {
        maxWait: 15000,
        timeout: 30000
    }
});


const orderSchema = z.object({
    orderId: z.uuid(),
    userId: z.uuid(),
    symbol: z.string().trim().min(1).refine(symbol => symbol !== "INR"),
    side: z.enum(["BUY", "SELL"]),
    type: z.literal("limit"),
    price: z.int32().positive(),
    quantity: z.int32().positive()
}).refine(order => Number.isSafeInteger(order.price * order.quantity), "Order value too large");


const cancelOrderSchema = z.object({
    orderId: z.uuid(),
    userId: z.uuid()
});

async function execute(transaction: ReturnType<typeof redis.multi>) {
    const results = await transaction.exec();

    if (!results) throw new Error("Redis transaction aborted");

    for (const [error] of results) {
        if (error) throw error;
    }
}

const reserveFunds = `
    if redis.call('EXISTS', KEYS[2]) == 1 then return -1 end

    local available = tonumber(redis.call('HGET', KEYS[1], ARGV[1]) or '0')
    local locked = tonumber(redis.call('HGET', KEYS[1], ARGV[2]) or '0')
    local amount = tonumber(ARGV[3])

    if not available or not locked then
        return redis.error_reply('Invalid balance')
    end

    if available < 0 or locked < 0 or available % 1 ~= 0 or locked % 1 ~= 0 then
        return redis.error_reply('Invalid balance')
    end

    if locked + amount > 9007199254740991 then
        return redis.error_reply('Invalid balance')
    end

    if available < amount then return 0 end

    redis.call('HINCRBY', KEYS[1], ARGV[1], '-' .. ARGV[3])
    redis.call('HINCRBY', KEYS[1], ARGV[2], ARGV[3])
    redis.call('SET', KEYS[2], 'PROCESSING')

    return 1
`;

async function cancelOrder(data: unknown) {
    const { orderId, userId } = cancelOrderSchema.parse(data);

    const order = await prisma.order.findUnique({
        where: { id: orderId }
    });

    if (!order) throw new Error("Order not found");

    if (order.userId !== userId) throw new Error("You do not own this order");

    if (order.status === "CANCELLED") return;

    if (!["OPEN", "PARTIALLY_FILLED"].includes(order.status)) {
        throw new Error(`Cannot cancel order with status ${order.status}`);
    }

    const remainingQty = order.quantity - order.filledQty;
    const balanceKey = `balance:${userId}`;
    const orderKey = `order:${orderId}`;
    const book = `orderBook:${order.symbol}:${order.side === "BUY" ? "bids" : "asks"}`;

    const resting = await redis.hgetall(orderKey);
    const member = resting.member;

    if (!member || remainingQty <= 0) {
        throw new Error("Invalid resting order");
    }

    if (Number(resting.quantity) !== remainingQty) {
        throw new Error("Order quantity mismatch");
    }

    if (await redis.zscore(book, member) === null) {
        throw new Error("Order missing from order book");
    }

    const asset = order.side === "BUY" ? "INR" : order.symbol;
    const refund = order.side === "BUY" ? remainingQty * order.price : remainingQty;
    const lockedBalance = Number(await redis.hget(balanceKey, `${asset}_locked`) || 0);

    if (!Number.isSafeInteger(refund) || !Number.isSafeInteger(lockedBalance)) {
        throw new Error("Invalid balance");
    }

    if (lockedBalance < refund) {
        throw new Error("Insufficient locked balance");
    }

    try {

        await redis.set("engine:inflight", orderId);

        const transaction = redis.multi();

        transaction.hincrby(balanceKey, `${asset}_locked`, -refund);
        transaction.hincrby(balanceKey, asset, refund);
        transaction.zrem(book, member);
        transaction.del(orderKey);

        await execute(transaction);

        await prisma.order.update({
            where: { id: orderId },
            data: { status: "CANCELLED" }
        });

        await redis.del("engine:inflight");

        console.log(`Order ${orderId} cancelled`);

    } catch (err) {
        void worker.pause(true).catch(console.error);
        throw err;
    }
}

const worker = new Worker("order-queue", async (job) => {

    if (await redis.exists("engine:inflight")) {
    void worker.pause(true).catch(console.error);
    throw new Error("Engine halted: needs reconciliation");
}

    if (job.name === "cancel-order") {
        await cancelOrder(job.data);
        return;
    }

    if (job.name !== "process-order") {
        throw new Error("Unknown job type");
    }

    const { orderId, userId, symbol, side, type, price, quantity } = orderSchema.parse(job.data);

    const marker = `engine:order:${orderId}`;
    const previous = await redis.get(marker);

    if (previous === "DONE") return;

    if (previous === "PROCESSING") {
        throw new Error(`Order ${orderId} needs reconciliation`);
    }

    const saved = await prisma.order.findUnique({
        where: { id: orderId },
        include: { stock: true }
    });

    if (!saved) throw new Error("Order not found");

    if (saved.userId !== userId || saved.symbol !== symbol || saved.stock.symbol !== symbol) {
        throw new Error("Order user or stock mismatch");
    }

    if (saved.side !== side || saved.type !== type || saved.price !== price || saved.quantity !== quantity) {
        throw new Error("Order details mismatch");
    }

    if (saved.status !== "PENDING" || saved.filledQty !== 0) {
        throw new Error("Order is not pending");
    }

    const isBuy = side === "BUY";
    const balanceKey = `balance:${userId}`;
    const asset = isBuy ? "INR" : symbol;
    const amount = isBuy ? price * quantity : quantity;

    try {

    await redis.set("engine:inflight", orderId);

    const result = await redis.eval(
        reserveFunds,
        2,
        balanceKey,
        marker,
        asset,
        `${asset}_locked`,
        String(amount)
    );

    if (result === 0) {
        await prisma.order.update({
            where: {
                id: orderId
            },
            data: {
                status: "REJECTED"
            }
        });

        await redis.set(marker, "DONE");
        await redis.del("engine:inflight");
        return;
    }

    if (result !== 1) {
        throw new Error("Order already processing");
    }

        await prisma.order.update({
            where: { id: orderId },
            data: { status: "OPEN" }
        });

        const book = `orderBook:${symbol}:${isBuy ? "bids" : "asks"}`;
        const opposing = `orderBook:${symbol}:${isBuy ? "asks" : "bids"}`;

        let remainingQty = quantity;

        let selfTrade = false;

        while (remainingQty > 0) {

            const index = isBuy ? 0 : -1;
            const best = await redis.zrange(opposing, index, index, "WITHSCORES");

            if (!best.length) break;

            const restingPrice = Number(best[1]);

            if (isBuy && price < restingPrice) break;
            if (!isBuy && price > restingPrice) break;

            const [member] = await redis.zrangebyscore(
                opposing, restingPrice, restingPrice, "LIMIT", 0, 1
            );

            if (!member) break;

            const restingId = member.slice(member.indexOf(":") + 1);
            const restingKey = `order:${restingId}`;
            const resting = await redis.hgetall(restingKey);

            if (!resting.quantity) {
                await redis.zrem(opposing, member);
                continue;
            }

            const restingQty = Number(resting.quantity);

            if (!Number.isSafeInteger(restingQty) || restingQty <= 0) {
                throw new Error("Invalid resting quantity");
            }

            if (!resting.userId || resting.symbol !== symbol || resting.type !== "limit") {
                throw new Error("Invalid resting order");
            }

            if (resting.side !== (isBuy ? "SELL" : "BUY") || Number(resting.price) !== restingPrice) {
                throw new Error("Resting order mismatch");
            }

            if (resting.userId === userId) {
                selfTrade = true;
                break;
            }

            const tradeQty = Math.min(remainingQty, restingQty);
            const tradeValue = tradeQty * restingPrice;

            const incomingStatus = tradeQty === remainingQty ? "FILLED" : "PARTIALLY_FILLED";
            const restingStatus = tradeQty === restingQty ? "FILLED" : "PARTIALLY_FILLED";

            await prisma.$transaction([
                prisma.fill.create({
                    data: {
                        stockId: saved.stockId,
                        orderId,
                        userId,
                        symbol,
                        side,
                        type,
                        price: restingPrice,
                        quantity: tradeQty,
                        filledQty: tradeQty
                    }
                }),

                prisma.fill.create({
                    data: {
                        stockId: saved.stockId,
                        orderId: restingId,
                        userId: resting.userId,
                        symbol,
                        side: resting.side,
                        type: resting.type,
                        price: restingPrice,
                        quantity: tradeQty,
                        filledQty: tradeQty
                    }
                }),

                prisma.order.update({
                    where: { id: orderId },
                    data: {
                        status: incomingStatus,
                        filledQty: { increment: tradeQty }
                    }
                }),

                prisma.order.update({
                    where: { id: restingId },
                    data: {
                        status: restingStatus,
                        filledQty: { increment: tradeQty }
                    }
                })
            ]);

            const buyerKey = `balance:${isBuy ? userId : resting.userId}`;
            const sellerKey = `balance:${isBuy ? resting.userId : userId}`;
            const lockedAmount = (isBuy ? price : restingPrice) * tradeQty;

            const settlement = redis.multi();

            settlement.hincrby(buyerKey, "INR_locked", -lockedAmount);
            settlement.hincrby(buyerKey, "INR", lockedAmount - tradeValue);
            settlement.hincrby(buyerKey, symbol, tradeQty);

            settlement.hincrby(sellerKey, `${symbol}_locked`, -tradeQty);
            settlement.hincrby(sellerKey, "INR", tradeValue);

            if (restingStatus === "FILLED") {
                settlement.zrem(opposing, member);
                settlement.del(restingKey);
            } else {
                settlement.hset(restingKey, "quantity", restingQty - tradeQty);
            }

            await execute(settlement);

            remainingQty -= tradeQty;

            console.log(`Trade: ${tradeQty} ${symbol} @ ${restingPrice}`);
        }

        const finish = redis.multi();

        if (selfTrade) {

            await prisma.order.update({
                where: {
                    id: orderId
                },
                data: {
                    status: "CANCELLED"
                }
            })

            // Refund unused locked balance
            const refund = isBuy ? price * remainingQty : remainingQty;

            const asset = isBuy ? "INR" : symbol;

            finish.hincrby(
                `balance:${userId}`,
                `${asset}_locked`,
                -refund
            )

            finish.hincrby(
                `balance:${userId}`,
                asset,
                refund
            )

        }
        else if (remainingQty > 0) {
            const sequence = await redis.incr("engine:order-sequence");
            const member = `${String(sequence).padStart(20, "0")}:${orderId}`;

            finish.hset(`order:${orderId}`, {
                userId,
                symbol,
                side,
                type,
                price: String(price),
                quantity: String(remainingQty),
                member
            });

            finish.zadd(book, price, member);
        }

        finish.set(marker, "DONE");
        await execute(finish);
        await redis.del("engine:inflight");

    } catch (err) {
        void worker.pause(true).catch(console.error);
        throw err;
    }

}, {
    connection: redis,
    concurrency: 1,
    autorun: false
});

worker.on("failed", (job, err) => {
    console.error(`Job ${job?.id} failed:`, err);
});

worker.on("error", err => console.error("Engine error:", err));

async function startEngine() {

    const inflight = await redis.get("engine:inflight");

    if (inflight !== null) {
        console.error("Engine halted: needs reconciliation");
        return;
    }

    console.log("Engine started");

    await worker.run();
}

startEngine().catch(console.error);