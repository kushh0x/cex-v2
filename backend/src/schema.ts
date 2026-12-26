import { z } from "zod";

export const signupSchema = z.object({
    username: z.string().trim().min(3, "Username must be at least 3 characters"),
    password: z.string().min(8, "Password must be at least 8 characters")
});

export const signinSchema = z.object({
    username: z.string().trim().min(1, "Username is required"),
    password: z.string().min(1, "Password is required")
});


export const orderSchema = z.object({
    stockSymbol: z.string().trim().min(1).refine(symbol => symbol !== "INR", "INR cannot be traded"),
    side: z.enum(["BUY", "SELL"]),
    type: z.literal("limit"),
    price: z.int32().positive(),
    quantity: z.int32().positive()
}).refine(order => Number.isSafeInteger(order.price * order.quantity), "Order value too large");


export const onrampSchema = z.object({
    amount: z.int().positive(),
    currency: z.enum(["INR", "USD"])
});


export const depositSchema = z.object({
    stockSymbol: z.string().trim().min(1).refine(symbol => !["INR"].includes(symbol.toUpperCase())),
    quantity: z.int32().positive()
})
