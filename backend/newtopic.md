1. Redis is an in-memory database. It stores data in RAM, not on a hard drive. This makes it 1000x faster than PostgreSQL, but if the server crashes, the data can be lost (unless you configure it to save to disk).

2. Docker is like a standardized shipping container that holds your kitchen (your API code, your Engine code).

3. Kubernetes is the Port Manager. If your kitchen catches fire (your server crashes), Kubernetes instantly builds a new kitchen. If 1000 customers walk in, Kubernetes builds 5 more kitchens (scaling).

4. Before Docker, if you wanted to run Redis on your laptop, you had to download the Redis installer, configure your OS, mess with system paths, and hope it didn't conflict with anything else. It was a nightmare.

5. Docker packages software (like Redis) into an isolated "container." You don't install Redis on your computer; you just tell Docker: "Run the Redis container." It runs perfectly inside its own little box, using port 6379, and doesn't mess up your OS.

6. redis and queue question

### REDIS QUESTION
``` bash
Why maxRetriesPerRequest: null?
By default, Redis will wait a certain amount of time (usually 20 retries) for a command to finish. If it takes too long, it throws an error and disconnects.

BullMQ (our Queue) uses a special Redis feature called "Blocking Commands." When the Engine asks Redis for an order, it essentially says: "I am going to sit here and wait. Don't disconnect me until an order arrives."
If we don't set maxRetriesPerRequest: null, Redis will time out, disconnect the Engine, and crash it with a MaxRetriesPerRequestError. Setting it to null tells Redis: "This connection is allowed to wait indefinitely."
```
### QUEUE QUESTION
```bash
What we are doing here: We are creating a mailbox inside Redis and naming it "order-queue". We are also passing the redis connection so BullMQ knows exactly which Redis server to put this mailbox on.

Why do we need it? (The "Why")
If we don't create the Queue, the API and Engine cannot talk. The API has to wait for the Engine to finish before responding to the user (which is what happened in CEX-v1). The Queue allows the API to drop the order and instantly move on.

What happens if we don't pass the connection?
If you do new Queue("order-queue") without passing the connection, BullMQ will try to auto-connect to a Redis server running on localhost:6379 with default settings. It might work locally, but it will fail in production (because production Redis requires passwords/URLs and won't allow the Engine to wait indefinitely). By passing the connection explicitly, we guarantee it uses our custom settings.

```