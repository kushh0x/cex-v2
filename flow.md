The Sequence of Building we are going to folow:

### Phase 1 (Workspace):
```bash
1. create the backend and engine folder for us
2. we will create the signup and signin endpoint in the backend folder
3. we will setup the redis for the api.ts to send the order in the queue
```


Phase 4 (Queue) - Empty API sends dummy order to empty Queue.

Phase 2 (Redis) - Set up memory structures.

Phase 3 (Engine) - Consume from Queue, match in memory.

Phase 5 (Postgres) - Save the results.

Phase 6 (WebSockets) - Tell the user.

The Redis way:

typescript
// Key: "balance:userId", Field: "STOCK_SYMBOL", Value: "amount"
await redis.hset("balance:1", "INR", 5000);
await redis.hset("balance:1", "AXS", 10);

// To add money (like an Onramp):
await redis.hincrby("balance:1", "INR", 5000); // Increases INR by 5000

// To read a user's balance:
const balance = await redis.hget("balance:1", "INR"); // Returns "10000"
Why we use a Hash: It groups all of a user's assets under one key (balance:1). So when the matching engine needs to check User 1's funds, it fetches balance:1 once, and it has their INR, AXS, SOL, etc., instantly.

The Redis way:

typescript
// Key: "orderbook:AXS:bids", Score: price (100), Value: orderId ("ord_1")
await redis.zadd("orderbook:AXS:bids", 100, "ord_1");
await redis.zadd("orderbook:AXS:bids", 105, "ord_2");

// To get the highest bid (best price), just ask for the last item:
const bestBid = await redis.zrange("orderbook:AXS:bids", -1, -1);

// To remove a filled order:
await redis.zrem("orderbook:AXS:bids", "ord_1");
