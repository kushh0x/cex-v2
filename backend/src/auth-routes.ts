import "dotenv/config";
import { Router } from "express";
import argon2 from "argon2";
import jwt from "jsonwebtoken";

import { prisma } from "./db";
import { signupSchema, signinSchema } from "./schema";
import { validation } from "./middleware/middleware";

const router = Router();

const JWT_SECRET = process.env.JWT_SECRET as string;

if (!JWT_SECRET) {
    throw new Error("JWT_SECRET is missing");
}


router.post("/signup", validation(signupSchema), async (req, res) => {

    const { username, password } = req.body;

    // Zod already validates username and password.

    const existingUser = await prisma.user.findUnique({
        where: { username }
    });

    if (existingUser) {
        return res.status(409).json({
            message: "This username already exists"
        });
    }

    const hashedPassword = await argon2.hash(password);

    try {

        await prisma.user.create({
            data: {
                username,
                password: hashedPassword
            }
        });

    } catch (error) {

        // FIX: Handle simultaneous signup requests
        // using the same username.
        if (
            typeof error === "object" && error !== null &&
            "code" in error && error.code === "P2002"
        ) {
            return res.status(409).json({
                message: "This username already exists"
            });
        }

        throw error;
    }

    res.status(200).json({
        message: "You have signed up"
    });
});


router.post("/signin", validation(signinSchema), async (req, res) => {

    const { username, password } = req.body;

    // FIX: Username is unique, so use findUnique.

    const existingUser = await prisma.user.findUnique({
        where: { username }
    });

    if (!existingUser) {
        return res.status(401).json({
            message: "Invalid username or password"
        });
    }

    const isMatch = await argon2.verify(
        existingUser.password,
        password
    );

    // SECURITY: Same error for invalid username and password.
    if (!isMatch) {
        return res.status(401).json({
            message: "Invalid username or password"
        });
    }

    // FIX: JWT should not remain valid forever.
    const token = jwt.sign(
        { userId: existingUser.id },
        JWT_SECRET,
        {
            expiresIn: "7d",
        }
    );

    // SECURITY: Improved cookie configuration.
    res.cookie("token", token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 7 * 24 * 60 * 60 * 1000
    });

    res.status(200).json({
        message: "You have signed in successfully"
    });
});


export default router;
