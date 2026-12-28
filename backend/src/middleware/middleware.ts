import "dotenv/config";
import type { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import type { ZodType } from "zod";
import { redis } from "../db";
import { rateLimitScript } from "../rate-limit";

const JWT_SECRET = process.env.JWT_SECRET as string;

if (!JWT_SECRET) {
    throw new Error("JWT_SECRET is missing");
}

declare global {
    namespace Express {
        interface Request {
            userId?: string;
        }
    }
}

// Request validation
export function validation(schema: ZodType) {
    return (req: Request, res: Response, next: NextFunction) => {
        const result = schema.safeParse(req.body);

        if (!result.success) {
            return res.status(400).json({
                message: "Validation failed",
                errors: result.error.issues
            });
        }

        req.body = result.data;
        next();
    };
}

// Authentication
export function authMiddleware(req: Request, res: Response, next: NextFunction) {
    const token = req.cookies?.token;

    if (!token) {
        return res.status(401).json({
            message: "Token not found"
        });
    }

    try {
        const decoded = jwt.verify(token, JWT_SECRET, {
            algorithms: ["HS256"]
        });

        if (typeof decoded === "string" || typeof decoded.userId !== "string" || !decoded.userId) {
            return res.status(401).json({
                message: "Invalid token payload"
            });
        }

        req.userId = decoded.userId;
        next();

    } catch {
        return res.status(401).json({
            message: "Invalid or expired token"
        });
    }
}

export async function rateLimit(
    req: Request,
    res: Response,
    next: NextFunction
) {
    const userId = req.userId;

    if (!userId) {
        return res.status(401).json({
            message: "Unauthorized"
        });
    }

    const key = `rate:${userId}`;

    const count = Number(await redis.eval(rateLimitScript, 1, key) );

    if (count > 100) {
        return res.status(429).json({
            message: "Too many requests. Please try again later"
        });
    }

    next();
}

