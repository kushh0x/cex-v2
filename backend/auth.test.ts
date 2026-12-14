import "dotenv/config";
import { describe, test, expect, afterAll } from "bun:test";
import argon2 from "argon2";
import jwt from "jsonwebtoken";
import { prisma, redis, queue } from "./src/db";

const BASE_URL = "http://localhost:3001";

const username = `auth_test_${crypto.randomUUID()}`;
const password = "TestPassword123";

let cookie = "";

// Helper function to send API requests.
async function request(
    path: string,
    method = "GET",
    body?: object,
    token?: string
) {
    return fetch(`${BASE_URL}${path}`, {
        method,
        headers: {
            "Content-Type": "application/json",
            ...(token ? { Cookie: token } : {})
        },
        body: body ? JSON.stringify(body) : undefined
    });
}

describe("Authentication Tests", () => {

    test("01. Reject invalid signup data", async () => {

        const res = await request("/signup", "POST", {
            username: "ab",
            password: "123"
        });

        expect(res.status).toBe(400);
    });


    test("02. Signup successfully", async () => {

        const res = await request("/signup", "POST", {
            username,
            password
        });

        expect(res.status).toBe(200);

        const user = await prisma.user.findUnique({
            where: { username }
        });

        expect(user).not.toBeNull();
    });


    test("03. Password is securely hashed", async () => {

        const user = await prisma.user.findUniqueOrThrow({
            where: { username }
        });

        expect(user.password).not.toBe(password);

        const isValid = await argon2.verify(
            user.password,
            password
        );

        expect(isValid).toBe(true);
    });


    test("04. Reject duplicate username", async () => {

        const res = await request("/signup", "POST", {
            username,
            password
        });

        expect(res.status).toBe(409);
    });


    test("05. Reject missing signin password", async () => {

        const res = await request("/signin", "POST", {
            username
        });

        expect(res.status).toBe(400);
    });


    test("06. Reject incorrect password", async () => {

        const res = await request("/signin", "POST", {
            username,
            password: "WrongPassword123"
        });

        expect(res.status).toBe(401);
    });


    test("07. Reject nonexistent user", async () => {

        const res = await request("/signin", "POST", {
            username: `unknown_${crypto.randomUUID()}`,
            password
        });

        expect(res.status).toBe(401);
    });


    test("08. Signin successfully and receive JWT cookie", async () => {

        const res = await request("/signin", "POST", {
            username,
            password
        });

        expect(res.status).toBe(200);

        const setCookie = res.headers.get("set-cookie");

        expect(setCookie).not.toBeNull();
        expect(setCookie?.toLowerCase()).toContain("httponly");
        expect(setCookie?.toLowerCase()).toContain("samesite=lax");

        // Extract token=JWT from the Set-Cookie header.
        cookie = setCookie!.split(";")[0]!;

        expect(cookie).toStartWith("token=");
    });


    test("09. JWT has valid user ID and expiration", async () => {

        const token = cookie.slice("token=".length);

        const decoded = jwt.verify(
            token,
            process.env.JWT_SECRET as string,
            { algorithms: ["HS256"] }
        );

        expect(typeof decoded).toBe("object");

        if (typeof decoded === "string") {
            throw new Error("Invalid JWT payload");
        }

        const user = await prisma.user.findUniqueOrThrow({
            where: { username }
        });

        expect(decoded.userId).toBe(user.id);
        expect(decoded.exp).toBeDefined();
        expect(decoded.iat).toBeDefined();

        // JWT should expire after seven days.
        expect(decoded.exp! - decoded.iat!).toBe(
            7 * 24 * 60 * 60
        );
    });


    test("10. Reject request without JWT", async () => {

        const res = await request("/balance");

        expect(res.status).toBe(401);
    });


    test("11. Reject invalid JWT", async () => {

        const res = await request(
            "/balance",
            "GET",
            undefined,
            "token=invalid-token"
        );

        expect(res.status).toBe(401);
    });


    test("12. Reject expired JWT", async () => {

        const token = jwt.sign(
            { userId: crypto.randomUUID() },
            process.env.JWT_SECRET as string,
            { expiresIn: -1 }
        );

        const res = await request(
            "/balance",
            "GET",
            undefined,
            `token=${token}`
        );

        expect(res.status).toBe(401);
    });


    test("13. Reject JWT with invalid user ID type", async () => {

        const token = jwt.sign(
            { userId: 12345 },
            process.env.JWT_SECRET as string
        );

        const res = await request(
            "/balance",
            "GET",
            undefined,
            `token=${token}`
        );

        expect(res.status).toBe(401);
    });


    test("14. Access protected endpoint with valid JWT", async () => {

        const res = await request(
            "/balance",
            "GET",
            undefined,
            cookie
        );

        expect(res.status).toBe(200);

        const data = await res.json() as {
            balance: Record<string, string>
        };

        expect(data.balance).toBeDefined();
    });

});


// Close test connections so Bun can exit.
afterAll(async () => {

    await queue.close();
    await redis.quit();
    await prisma.$disconnect();

});