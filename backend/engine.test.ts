import "dotenv/config";
import {
    describe,
    test,
    expect,
    beforeAll,
    afterAll
} from "bun:test";

import { prisma, redis, queue } from "./src/db";

const BASE_URL = "http://localhost:3001";
const RUN_ID = crypto.randomUUID();

const password = "TestPassword123";

// Unique stock prevents matching with existing orders.
const symbol = `TEST_${RUN_ID.replaceAll("-", "")}`;

type TestUser = {
    id: string;
    username: string;
    cookie: string;
};

type OrderResponse = {
    orderId: string;
    message: string;
};

let buyer: TestUser;
let seller: TestUser;
let seller2: TestUser;


// =========================
// HELPER FUNCTIONS
// =========================

// Send HTTP requests to the running backend.
async function request(
    path: string,
    method = "GET",
    body?: object,
    cookie?: string,
    idempotencyKey?: string
) {

    return fetch(`${BASE_URL}${path}`, {
        method,
        headers: {
            "Content-Type": "application/json",
            ...(cookie ? { Cookie: cookie } : {}),
            ...(idempotencyKey
                ? { "Idempotency-Key": idempotencyKey }
                : {})
        },
        body: body ? JSON.stringify(body) : undefined
    });
}


// Create and authenticate a unique test user.
async function createUser(name: string): Promise<TestUser> {

    const username = `${name}_${RUN_ID}`;

    const signup = await request("/signup", "POST", {
        username,
        password
    });

    expect(signup.status).toBe(200);

    const signin = await request("/signin", "POST", {
        username,
        password
    });

    expect(signin.status).toBe(200);

    const cookie = signin.headers
        .get("set-cookie")!
        .split(";")[0]!;

    const user = await prisma.user.findUniqueOrThrow({
        where: { username }
    });

    return {
        id: user.id,
        username,
        cookie
    };
}


// Place an order using the real API.
async function placeOrder(
    user: TestUser,
    side: "BUY" | "SELL",
    price: number,
    quantity: number
) {

    const res = await request(
        "/order",
        "POST",
        {
            stockSymbol: symbol,
            type: "limit",
            side,
            price,
            quantity
        },
        user.cookie
    );

    expect(res.status).toBe(202);

    const data = await res.json() as OrderResponse;

    expect(data.orderId).toBeDefined();

    return data.orderId;
}


// Wait until the engine reaches the expected order status.
async function waitForOrder(
    orderId: string,
    status: string
) {

    const deadline = Date.now() + 20000;

    while (Date.now() < deadline) {

        const order = await prisma.order.findUnique({
            where: { id: orderId }
        });

        if (order?.status === status) {

            // The database status can change before Redis
            // settlement finishes. Wait for the engine marker.
            const marker = await redis.get(
                `engine:order:${orderId}`
            );

            if (marker === "DONE") {
                return order;
            }
        }

        await Bun.sleep(100);
    }

    throw new Error(
        `Order ${orderId} did not reach ${status}`
    );
}


// Read a user's available or locked balance.
async function balance(
    user: TestUser,
    asset: string
) {

    return Number(
        await redis.hget(`balance:${user.id}`, asset) || 0
    );
}


// Cancel an order and wait for completion.
async function cancelOrder(
    user: TestUser,
    orderId: string
) {

    const res = await request(
        `/order/${orderId}`,
        "DELETE",
        undefined,
        user.cookie
    );

    expect(res.status).toBe(202);

    await waitForOrder(orderId, "CANCELLED");
}


// =========================
// TEST SETUP
// =========================

beforeAll(async () => {

    buyer = await createUser("buyer");
    seller = await createUser("seller");
    seller2 = await createUser("seller2");

    // Dedicated stock for this test run.
    await prisma.stock.create({
        data: {
            name: "Integration Test Stock",
            symbol
        }
    });

    // Fund both sellers through the real deposit API.
    for (const user of [seller, seller2]) {
        const res = await request(
            "/deposit",
            "POST",
            {
                stockSymbol: symbol,
                quantity: 100
            },
            user.cookie,
            crypto.randomUUID()
        );

        expect(res.status).toBe(200);
        expect(await balance(user, symbol)).toBe(100);
    }

}, 30000);


// =========================
// EXCHANGE TESTS
// =========================

describe("Exchange Integration Tests", () => {

    test("01. Deposit INR successfully", async () => {

        const res = await request(
            "/onramp",
            "POST",
            {
                amount: 100000,
                currency: "INR"
            },
            buyer.cookie,
            crypto.randomUUID()
        );

        expect(res.status).toBe(200);
        expect(await balance(buyer, "INR")).toBe(100000);
    });


    test("02. Reject invalid deposit amounts", async () => {

        for (const amount of [-100, 0, 10.5]) {

            const res = await request(
                "/onramp",
                "POST",
                { amount, currency: "INR" },
                buyer.cookie,
                crypto.randomUUID()
            );

            expect(res.status).toBe(400);
        }

        expect(await balance(buyer, "INR")).toBe(100000);
    });


    test("03. Reject unsupported currency", async () => {

        const res = await request(
            "/onramp",
            "POST",
            {
                amount: 1000,
                currency: "INVALID"
            },
            buyer.cookie,
            crypto.randomUUID()
        );

        expect(res.status).toBe(400);
    });


    test("04. Reject invalid order data", async () => {

        const validOrder = {
            stockSymbol: symbol,
            type: "limit",
            side: "BUY",
            price: 100,
            quantity: 10
        };

        const invalidOrders = [
            { price: -100 },
            { price: 0 },
            { price: 10.5 },
            { quantity: 0 },
            { quantity: -5 },
            { quantity: 1.5 },
            { type: "market" },
            { side: "INVALID" },
            { stockSymbol: "INR" },
            {
                price: 2147483647,
                quantity: 2147483647
            }
        ];

        for (const invalid of invalidOrders) {

            const res = await request(
                "/order",
                "POST",
                { ...validOrder, ...invalid },
                buyer.cookie
            );

            expect(res.status).toBe(400);
        }
    });


    test("05. Reject nonexistent stock", async () => {

        const res = await request(
            "/order",
            "POST",
            {
                stockSymbol: `UNKNOWN_${RUN_ID}`,
                type: "limit",
                side: "BUY",
                price: 100,
                quantity: 1
            },
            buyer.cookie
        );

        expect(res.status).toBe(404);
    });


    test("06. Reject BUY with insufficient funds", async () => {

        const res = await request(
            "/order",
            "POST",
            {
                stockSymbol: symbol,
                type: "limit",
                side: "BUY",
                price: 100000,
                quantity: 100
            },
            buyer.cookie
        );

        expect(res.status).toBe(400);
    });


    test("07. Reject SELL with insufficient shares", async () => {

        const res = await request(
            "/order",
            "POST",
            {
                stockSymbol: symbol,
                type: "limit",
                side: "SELL",
                price: 100,
                quantity: 1000
            },
            seller.cookie
        );

        expect(res.status).toBe(400);
    });


    test("08. BUY order locks INR and cancellation refunds it", async () => {

        const initial = await balance(buyer, "INR");

        const orderId = await placeOrder(
            buyer, "BUY", 100, 10
        );

        const order = await waitForOrder(orderId, "OPEN");

        expect(order.filledQty).toBe(0);
        expect(await balance(buyer, "INR")).toBe(initial - 1000);
        expect(await balance(buyer, "INR_locked")).toBe(1000);

        await cancelOrder(buyer, orderId);

        expect(await balance(buyer, "INR")).toBe(initial);
        expect(await balance(buyer, "INR_locked")).toBe(0);

        expect(await redis.exists(`order:${orderId}`)).toBe(0);

    }, 45000);


    test("09. SELL order locks shares and cancellation refunds them", async () => {

        const initial = await balance(seller, symbol);

        const orderId = await placeOrder(
            seller, "SELL", 100, 10
        );

        await waitForOrder(orderId, "OPEN");

        expect(await balance(seller, symbol)).toBe(initial - 10);
        expect(await balance(seller, `${symbol}_locked`)).toBe(10);

        await cancelOrder(seller, orderId);

        expect(await balance(seller, symbol)).toBe(initial);
        expect(await balance(seller, `${symbol}_locked`)).toBe(0);

    }, 45000);


    test("10. Full order matching and settlement", async () => {

        const buyerINR = await balance(buyer, "INR");
        const buyerShares = await balance(buyer, symbol);

        const sellerINR = await balance(seller, "INR");
        const sellerShares = await balance(seller, symbol);

        const sellId = await placeOrder(
            seller, "SELL", 100, 10
        );

        await waitForOrder(sellId, "OPEN");

        const buyId = await placeOrder(
            buyer, "BUY", 100, 10
        );

        const buy = await waitForOrder(buyId, "FILLED");
        const sell = await waitForOrder(sellId, "FILLED");

        expect(buy.filledQty).toBe(10);
        expect(sell.filledQty).toBe(10);

        expect(await balance(buyer, "INR")).toBe(buyerINR - 1000);
        expect(await balance(buyer, symbol)).toBe(buyerShares + 10);

        expect(await balance(seller, "INR")).toBe(sellerINR + 1000);
        expect(await balance(seller, symbol)).toBe(sellerShares - 10);

        expect(await balance(buyer, "INR_locked")).toBe(0);
        expect(await balance(seller, `${symbol}_locked`)).toBe(0);

        const fills = await prisma.fill.findMany({
            where: {
                orderId: { in: [buyId, sellId] }
            }
        });

        expect(fills.length).toBe(2);

        for (const fill of fills) {
            expect(fill.price).toBe(100);
            expect(fill.quantity).toBe(10);
        }

    }, 65000);


    test("11. Partial fill and remaining quantity cancellation", async () => {

        const initialINR = await balance(buyer, "INR");

        const sellId = await placeOrder(
            seller, "SELL", 100, 4
        );

        await waitForOrder(sellId, "OPEN");

        const buyId = await placeOrder(
            buyer, "BUY", 100, 10
        );

        const buy = await waitForOrder(
            buyId, "PARTIALLY_FILLED"
        );

        expect(buy.filledQty).toBe(4);

        expect(await balance(buyer, "INR_locked")).toBe(600);

        const restingQty = await redis.hget(
            `order:${buyId}`,
            "quantity"
        );

        expect(Number(restingQty)).toBe(6);

        await cancelOrder(buyer, buyId);

        // Only the executed four shares should cost money.
        expect(await balance(buyer, "INR")).toBe(initialINR - 400);
        expect(await balance(buyer, "INR_locked")).toBe(0);

    }, 65000);


    test("12. Price improvement refunds excess locked INR", async () => {

        const initialINR = await balance(buyer, "INR");

        const sellId = await placeOrder(
            seller, "SELL", 100, 5
        );

        await waitForOrder(sellId, "OPEN");

        // Buyer is willing to pay 120, but seller asks 100.
        const buyId = await placeOrder(
            buyer, "BUY", 120, 5
        );

        await waitForOrder(buyId, "FILLED");

        // Locked 600, actual trade cost 500, refund 100.
        expect(await balance(buyer, "INR")).toBe(initialINR - 500);
        expect(await balance(buyer, "INR_locked")).toBe(0);

        const fill = await prisma.fill.findFirstOrThrow({
            where: { orderId: buyId }
        });

        expect(fill.price).toBe(100);
        expect(fill.quantity).toBe(5);

    }, 45000);


    test("13. Match multiple price levels", async () => {

        const initialINR = await balance(buyer, "INR");

        const sell1 = await placeOrder(
            seller, "SELL", 100, 4
        );

        await waitForOrder(sell1, "OPEN");

        const sell2 = await placeOrder(
            seller2, "SELL", 105, 3
        );

        await waitForOrder(sell2, "OPEN");

        const buyId = await placeOrder(
            buyer, "BUY", 110, 10
        );

        const order = await waitForOrder(
            buyId, "PARTIALLY_FILLED"
        );

        expect(order.filledQty).toBe(7);

        await waitForOrder(sell1, "FILLED");
        await waitForOrder(sell2, "FILLED");

        // Remaining 3 shares at limit price 110.
        expect(await balance(buyer, "INR_locked")).toBe(330);

        const fills = await prisma.fill.findMany({
            where: { orderId: buyId },
            orderBy: { price: "asc" }
        });

        expect(fills.length).toBe(2);

        expect(fills[0]!.price).toBe(100);
        expect(fills[0]!.quantity).toBe(4);

        expect(fills[1]!.price).toBe(105);
        expect(fills[1]!.quantity).toBe(3);

        await cancelOrder(buyer, buyId);

        // 4 × 100 + 3 × 105 = 715
        expect(await balance(buyer, "INR")).toBe(initialINR - 715);

    }, 100000);


    test("14. FIFO priority for equal-price SELL orders", async () => {

        const first = await placeOrder(
            seller, "SELL", 100, 5
        );

        await waitForOrder(first, "OPEN");

        const second = await placeOrder(
            seller2, "SELL", 100, 5
        );

        await waitForOrder(second, "OPEN");

        const buyId = await placeOrder(
            buyer, "BUY", 100, 6
        );

        await waitForOrder(buyId, "FILLED");

        const firstOrder = await waitForOrder(first, "FILLED");

        const secondOrder = await waitForOrder(
            second, "PARTIALLY_FILLED"
        );

        expect(firstOrder.filledQty).toBe(5);
        expect(secondOrder.filledQty).toBe(1);

        await cancelOrder(seller2, second);

    }, 100000);


    test("15. Incoming SELL matches highest BUY price first", async () => {

        const first = await placeOrder(
            buyer, "BUY", 100, 5
        );

        await waitForOrder(first, "OPEN");

        const second = await placeOrder(
            buyer, "BUY", 110, 5
        );

        await waitForOrder(second, "OPEN");

        const sellId = await placeOrder(
            seller, "SELL", 90, 5
        );

        await waitForOrder(sellId, "FILLED");
        await waitForOrder(second, "FILLED");

        const lowerBid = await waitForOrder(first, "OPEN");

        expect(lowerBid.filledQty).toBe(0);

        const fill = await prisma.fill.findFirstOrThrow({
            where: { orderId: sellId }
        });

        expect(fill.price).toBe(110);

        await cancelOrder(buyer, first);

    }, 100000);


    test("16. Cannot cancel another user's order", async () => {

        const orderId = await placeOrder(
            buyer, "BUY", 100, 5
        );

        await waitForOrder(orderId, "OPEN");

        const res = await request(
            `/order/${orderId}`,
            "DELETE",
            undefined,
            seller.cookie
        );

        expect(res.status).toBe(403);

        const order = await prisma.order.findUniqueOrThrow({
            where: { id: orderId }
        });

        expect(order.status).toBe("OPEN");

        await cancelOrder(buyer, orderId);

    }, 45000);


    test("17. Duplicate cancellation does not refund twice", async () => {

        const initialINR = await balance(buyer, "INR");

        const orderId = await placeOrder(
            buyer, "BUY", 100, 5
        );

        await waitForOrder(orderId, "OPEN");

        await cancelOrder(buyer, orderId);

        const res = await request(
            `/order/${orderId}`,
            "DELETE",
            undefined,
            buyer.cookie
        );

        expect(res.status).toBe(200);

        expect(await balance(buyer, "INR")).toBe(initialINR);
        expect(await balance(buyer, "INR_locked")).toBe(0);

    }, 45000);


    test("18. Order book depth returns correct prices and IDs", async () => {

        const bid1 = await placeOrder(
            buyer, "BUY", 90, 2
        );

        await waitForOrder(bid1, "OPEN");

        const bid2 = await placeOrder(
            buyer, "BUY", 95, 2
        );

        await waitForOrder(bid2, "OPEN");

        const ask = await placeOrder(
            seller, "SELL", 110, 2
        );

        await waitForOrder(ask, "OPEN");

        const res = await request(
            `/depth/${symbol}`,
            "GET",
            undefined,
            buyer.cookie
        );

        expect(res.status).toBe(200);

        const data = await res.json() as {
            bids: { orderId: string; price: number }[];
            asks: { orderId: string; price: number }[];
        };

        expect(data.bids.length).toBe(2);
        expect(data.asks.length).toBe(1);

        expect(data.bids[0]!.orderId).toBe(bid2);
        expect(data.bids[0]!.price).toBe(95);

        expect(data.bids[1]!.orderId).toBe(bid1);
        expect(data.bids[1]!.price).toBe(90);

        expect(data.asks[0]!.orderId).toBe(ask);
        expect(data.asks[0]!.price).toBe(110);

        await cancelOrder(buyer, bid1);
        await cancelOrder(buyer, bid2);
        await cancelOrder(seller, ask);

    }, 150000);


    test("19. User can fetch only their own orders", async () => {

        const res = await request(
            "/orders",
            "GET",
            undefined,
            buyer.cookie
        );

        expect(res.status).toBe(200);

        const data = await res.json() as {
            orders: { userId: string }[]
        };

        expect(data.orders.length).toBeGreaterThan(0);

        for (const order of data.orders) {
            expect(order.userId).toBe(buyer.id);
        }
    });


    test("20. User can fetch only their own fills", async () => {

        const res = await request(
            "/fills",
            "GET",
            undefined,
            buyer.cookie
        );

        expect(res.status).toBe(200);

        const data = await res.json() as {
            fills: { userId: string }[]
        };

        expect(data.fills.length).toBeGreaterThan(0);

        for (const fill of data.fills) {
            expect(fill.userId).toBe(buyer.id);
        }
    });


    test("21. Balance endpoint matches Redis balances", async () => {

        const res = await request(
            "/balance",
            "GET",
            undefined,
            buyer.cookie
        );

        expect(res.status).toBe(200);

        const data = await res.json() as {
            balance: Record<string, string>
        };

        const actual = await redis.hgetall(
            `balance:${buyer.id}`
        );

        expect(data.balance).toEqual(actual);
    });


    test("22. Prevent self-trading", async () => {

        // Record initial balances
        const initialINR = await balance(buyer, "INR");
        const initialShares = await balance(buyer, symbol);

        // Place SELL order
        const sellId = await placeOrder(
            buyer, "SELL", 100, 10
        );

        await waitForOrder(sellId, "OPEN");

        // Same user places matching BUY order
        const buyId = await placeOrder(
            buyer, "BUY", 100, 10
        );

        const buyOrder = await waitForOrder(
            buyId, "CANCELLED"
        );

        const sellOrder = await waitForOrder(
            sellId, "OPEN"
        );

        // Verify no shares were traded
        expect(buyOrder.filledQty).toBe(0);
        expect(sellOrder.filledQty).toBe(0);

        // Verify INR was refunded
        expect(await balance(buyer, "INR")).toBe(initialINR);
        expect(await balance(buyer, "INR_locked")).toBe(0);

        // SELL order should still have locked shares
        expect(await balance(buyer, symbol)).toBe(initialShares - 10);
        expect(await balance(buyer, `${symbol}_locked`)).toBe(10);

        // Verify no fills were created
        const fills = await prisma.fill.findMany({
            where: {
                orderId: {
                    in: [buyId, sellId]
                }
            }
        });

        expect(fills.length).toBe(0);

        // Cleanup the remaining SELL order
        await cancelOrder(buyer, sellId);

        expect(await balance(buyer, symbol)).toBe(initialShares);
        expect(await balance(buyer, `${symbol}_locked`)).toBe(0);

    }, 65000);


    test("23. Onramp prevents duplicate credits", async () => {

        const initial = await balance(buyer, "INR");
        const key = crypto.randomUUID();
        const body = { amount: 1000, currency: "INR" };

        for (let i = 0; i < 2; i++) {
            const res = await request(
                "/onramp",
                "POST",
                body,
                buyer.cookie,
                key
            );

            expect(res.status).toBe(200);
            expect(await balance(buyer, "INR")).toBe(initial + 1000);
        }
    });


    test("24. Onramp rejects conflicting idempotency key", async () => {

        const initial = await balance(buyer, "INR");
        const key = crypto.randomUUID();

        const first = await request(
            "/onramp",
            "POST",
            { amount: 1000, currency: "INR" },
            buyer.cookie,
            key
        );

        expect(first.status).toBe(200);
        expect(await balance(buyer, "INR")).toBe(initial + 1000);

        const second = await request(
            "/onramp",
            "POST",
            { amount: 2000, currency: "INR" },
            buyer.cookie,
            key
        );

        expect(second.status).toBe(409);
        expect(await balance(buyer, "INR")).toBe(initial + 1000);
    });


    test("25. Onramp requires idempotency key", async () => {

        const initial = await balance(buyer, "INR");

        const res = await request(
            "/onramp",
            "POST",
            { amount: 1000, currency: "INR" },
            buyer.cookie
        );

        expect(res.status).toBe(400);
        expect(await balance(buyer, "INR")).toBe(initial);
    });


    test("26. Share deposit prevents duplicate credits", async () => {

        const initial = await balance(buyer, symbol);
        const key = crypto.randomUUID();
        const body = { stockSymbol: symbol, quantity: 10 };

        for (let i = 0; i < 2; i++) {
            const res = await request(
                "/deposit",
                "POST",
                body,
                buyer.cookie,
                key
            );

            expect(res.status).toBe(200);
            expect(await balance(buyer, symbol)).toBe(initial + 10);
        }
    });


    test("27. Share deposit rejects conflicting idempotency key", async () => {

        const initial = await balance(buyer, symbol);
        const key = crypto.randomUUID();

        const first = await request(
            "/deposit",
            "POST",
            { stockSymbol: symbol, quantity: 10 },
            buyer.cookie,
            key
        );

        expect(first.status).toBe(200);
        expect(await balance(buyer, symbol)).toBe(initial + 10);

        const second = await request(
            "/deposit",
            "POST",
            { stockSymbol: symbol, quantity: 20 },
            buyer.cookie,
            key
        );

        expect(second.status).toBe(409);
        expect(await balance(buyer, symbol)).toBe(initial + 10);
    });


    test("28. Share deposit requires idempotency key", async () => {

        const initial = await balance(buyer, symbol);

        const res = await request(
            "/deposit",
            "POST",
            { stockSymbol: symbol, quantity: 10 },
            buyer.cookie
        );

        expect(res.status).toBe(400);
        expect(await balance(buyer, symbol)).toBe(initial);
    });


    test("29. Rate limit rejects excessive requests", async () => {

    const user = await createUser("rateLimitUser");
    const key = crypto.randomUUID();

    for (let i = 1; i <= 100; i++) {

        const res = await request(
            "/onramp",
            "POST",
            { amount: 100, currency: "INR" },
            user.cookie,
            key
        );

        expect(res.status).toBe(200);
    }

    // Send the 101st request
    const res = await request(
        "/onramp",
        "POST",
        { amount: 100, currency: "INR" },
        user.cookie,
        key
    );

    expect(res.status).toBe(429);

    expect(await balance(user, "INR")).toBe(100);

}, 60000);

    test("30. No remaining locked funds or shares", async () => {

        expect(await balance(buyer, "INR_locked")).toBe(0);
        expect(await balance(buyer, `${symbol}_locked`)).toBe(0);

        expect(
            await balance(seller, `${symbol}_locked`)
        ).toBe(0);

        expect(
            await balance(seller2, `${symbol}_locked`)
        ).toBe(0);

        expect(
            await redis.zcard(`orderBook:${symbol}:bids`)
        ).toBe(0);

        expect(
            await redis.zcard(`orderBook:${symbol}:asks`)
        ).toBe(0);
    });

});


// =========================
// CLOSE CONNECTIONS
// =========================

afterAll(async () => {

    await queue.close();
    await redis.quit();
    await prisma.$disconnect();

});
