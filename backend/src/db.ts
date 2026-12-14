import "dotenv/config";
import Redis from "ioredis";
import { Queue } from "bullmq";
import { PrismaClient } from "../../packages/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

// PostgreSQL connection
const adapter = new PrismaPg({
    connectionString: process.env.DIRECT_URL
});

export const prisma = new PrismaClient({ adapter });

// Redis connection
export const redis = new Redis(
    process.env.REDIS_URL || "redis://localhost:6379",
    {
        maxRetriesPerRequest: 1
    }
);

// BullMQ producer
export const queue = new Queue("order-queue", {
    connection: redis
});