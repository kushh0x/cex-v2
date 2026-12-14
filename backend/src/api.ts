import "dotenv/config";
import express, { type Request, type Response, type NextFunction } from "express";
import cookieParser from "cookie-parser";

import { prisma, queue } from "./db";
import authRoutes from "./auth-routes";
import exchangeRoutes from "./exchange-routes";
import seed from "./seed";

const app = express();

app.use(express.json());
app.use(cookieParser());

app.use(authRoutes);
app.use(exchangeRoutes);

app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    console.error(err);

    if (res.headersSent) return next(err);

    res.status(500).json({ message: "Internal server error" });
});

try {
    await prisma.$connect();
    await queue.waitUntilReady();
    await seed();

    app.listen(3001, () => {
        console.log("Server is running on port 3001");
    });
} catch (err) {
    console.error("Server startup failed:", err);
    process.exit(1);
}
