require('dotenv').config();
const axios = require('axios');
const { ethers } = require('ethers');
const { Worker } = require("worker_threads");

const {
    PRIVATE_KEY,
    JWT,
    MINT_COUNT,
    RPC = "https://bsc.drpc.org",
    API_BASE = "https://www.b402.ai/api/api/v1",
    CONTRACTRELAY = "0xa21dd85bea08008e5365ab1ba28f0f4994b983ce", // tempat USDT masuk
    RELAYER = "0xE1Af7DaEa624bA3B5073f24A6Ea5531434D82d88",     // relayer B402
    TOKEN = "0x55d398326f99059fF775485246999027B3197955",
    WORKER_COUNT = 20,
    RECIPIENT: RECIPIENT_ENV,                                   // opsional: override NFT receiver
} = process.env;

const provider = new ethers.JsonRpcProvider(RPC);
const wallet = new ethers.Wallet(PRIVATE_KEY, provider);
const WALLET = wallet.address;

// 🔹 NFT receiver (minter). Default: WALLET, bisa override lewat .env RECIPIENT kalau mau.
const RECIPIENT = RECIPIENT_ENV && RECIPIENT_ENV !== "" ? RECIPIENT_ENV : WALLET;

const delay = (ms) => new Promise(r => setTimeout(r, ms));

async function approveUnlimited() {
    const abi = ["function approve(address spender, uint256 value)"];
    const token = new ethers.Contract(TOKEN, abi, wallet);
    const Max = ethers.MaxUint256;

    console.log("--- Approving unlimited USDT for RELAYER...");
    const tx = await token.approve(RELAYER, Max);
    console.log("--- Approve TX:", tx.hash);
    await tx.wait();
    console.log("--- Unlimited USDT approved!");
}

// 🔹 buildPermit: USDT keluar dari WALLET → CONTRACTRELAY (0x42d59...), seperti contoh yang kamu kirim
async function buildPermit(amount, relayerContract) {
    const net = await provider.getNetwork();
    const now = Math.floor(Date.now() / 1000);

    const msg = {
        token: TOKEN,
        from: WALLET,          // pemilik USDT (minter)
        to: CONTRACTRELAY,     // penerima USDT (kontrak 0x42d59...)
        value: amount,
        validAfter: now - 20,
        validBefore: now + 1800,
        nonce: ethers.hexlify(ethers.randomBytes(32))
    };

    const domain = {
        name: "B402",
        version: "1",
        chainId: net.chainId,
        verifyingContract: relayerContract
    };

    const types = {
        TransferWithAuthorization: [
            { name: "token", type: "address" },
            { name: "from", type: "address" },
            { name: "to", type: "address" },
            { name: "value", type: "uint256" },
            { name: "validAfter", type: "uint256" },
            { name: "validBefore", type: "uint256" },
            { name: "nonce", type: "bytes32" }
        ]
    };

    const sig = await wallet.signTypedData(domain, types, msg);
    return { authorization: msg, signature: sig };
}

(async () => {
    console.log("B402 - WORKERS - SPAM - OTW 🚀");
    console.log("WALLET (minter)    :", WALLET);
    console.log("NFT RECIPIENT      :", RECIPIENT);
    console.log("USDT → CONTRACTRELAY:", CONTRACTRELAY);

    const jwt = JWT;

    // 1. Approve USDT unlimited ke RELAYER
    await approveUnlimited();

    // 2. Tes JWT + ambil paymentRequirements via 402
    console.log("--- Fetching payment requirements via 402...");
    let pay;
    try {
        await axios.post(
            `${API_BASE}/faucet/drip`,
            { recipientAddress: RECIPIENT },                 // 🔹 NFT akan dikirim ke RECIPIENT (minter)
            { headers: { Authorization: `Bearer ${jwt}` } }
        );
    } catch (err) {
        if (err.response?.status === 402) {
            pay = err.response.data.paymentRequirements;
            console.log("--- JWT VALID");
            console.log("--- Payment amount    :", pay.amount);
            console.log("--- pay.network       :", pay.network);
            console.log("--- pay.relayerContract:", pay.relayerContract);
        } else {
            console.error(err.response?.data || err.message);
            throw new Error("--- JWT Invalid / tidak bisa baca paymentRequirements");
        }
    }

    // 3. Build semua permit sesuai amount dari server
    console.log(`--- Build ${MINT_COUNT} permits...`);
    const permits = [];
    for (let i = 0; i < MINT_COUNT; i++) {
        permits.push(await buildPermit(pay.amount, pay.relayerContract));
        console.log(`✔ Permit ${i + 1}`);
    }

    // 4. Kirim ke banyak worker paralel (flow asli tetap sama)
    console.log(`\n[Spam ${WORKER_COUNT} workers]`);
    let nextTask = 0;
    let finished = 0;
    const results = new Array(MINT_COUNT);
    const workers = [];

    function assignJob(worker) {
        if (nextTask >= MINT_COUNT) return;
        const p = permits[nextTask];
        const jobIndex = nextTask;
        worker.busy = true;
        worker.postMessage({
            index: jobIndex + 1,
            jwt,
            API_BASE,
            RECIPIENT,     // 🔹 ini yang dipakai worker.js untuk call /faucet/drip → NFT ke RECIPIENT
            TOKEN,
            p,
            pay,
        });
        nextTask++;
    }

    for (let i = 0; i < WORKER_COUNT; i++) {
        const worker = new Worker("./worker.js");
        worker.busy = false;
        workers.push(worker);

        worker.on("message", (res) => {
            results[res.index - 1] = res;
            worker.busy = false;
            finished++;

            console.log(
                res.success
                    ? `🟩 Mint #${res.index} SUCCESS → ${res.tx}`
                    : `🟥 Mint #${res.index} FAILED → ${JSON.stringify(res.error)}`
            );

            if (finished === MINT_COUNT) {
                console.log("\n🎉 DONE — ALL PERMITS FINISHED!");
                workers.forEach(w => w.terminate());
                return;
            }
            assignJob(worker);
        });

        worker.on("error", (err) => {
            console.log("❌ Worker error:", err);
        });

        worker.on("exit", (code) => {
            if (code !== 0) console.log(`⚠ Worker stopped, code=${code}`);
        });

        assignJob(worker);
    }
})();
