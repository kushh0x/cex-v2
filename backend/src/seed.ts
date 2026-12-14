import { prisma } from "./db";

async function seed() {

    await prisma.stock.createMany({
        data: [
            { name: "Axis", symbol: "AXS" },
            { name: "Google", symbol: "GGL" },
            { name: "Amazon", symbol: "AMZ" }
        ],
        skipDuplicates: true
    });

    console.log("Stocks added successfully");
}

export default seed;