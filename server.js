require("dotenv").config();

const express = require("express");
const mongoose = require("mongoose");
const TelegramBot = require("node-telegram-bot-api");
const path = require("path");
const fs = require("fs");

const app = express();
app.use(express.json({ limit: "1mb" }));

const PORT = Number(process.env.PORT) || 10000;
const BOT_TOKEN = process.env.BOT_TOKEN;
const MONGO_URL = process.env.MONGO_URL;
const ADMIN_ID = String(process.env.ADMIN_ID || "6913338086").trim();
const ADMIN_USERNAME = String(process.env.ADMIN_USERNAME || "@Maraimovv19").trim();
const ADMIN_TOKEN = String(process.env.ADMIN_TOKEN || "").trim();

const LOCK_MS = 24 * 60 * 60 * 1000;
const RETRY_DELAY_MS = 5000;

const OrderSchema = new mongoose.Schema(
  {
    itemId: { type: String, required: true, trim: true, index: true },
    itemName: { type: String, default: "", trim: true },
    category: { type: String, default: "", trim: true },
    priceSom: { type: Number, default: 0, min: 0 },
    buyerId: { type: String, default: "", trim: true },
    buyerUsername: { type: String, default: "", trim: true },
    status: {
      type: String,
      enum: ["pending", "sold_24h", "cancelled", "refunded"],
      default: "pending",
      index: true,
    },
    soldUntil: { type: Date, default: null, index: true },
  },
  { timestamps: true }
);

// Faol 24 soatlik qulf uchun qisman noyob indeks (race condition'dan himoya)
OrderSchema.index(
  { itemId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: "sold_24h" },
  }
);

const Order = mongoose.models.Order || mongoose.model("Order", OrderSchema);

mongoose.connection.on("connected", () => {
  console.log("MongoDB ulandi");
});

mongoose.connection.on("disconnected", () => {
  console.warn("MongoDB uzildi, qayta ulanish kutilmoqda...");
});

mongoose.connection.on("error", (err) => {
  console.error("MongoDB runtime xato:", err.message);
});

let isConnecting = false;
let retryTimer = null;

async function connectMongoWithRetry() {
  if (!MONGO_URL) {
    console.warn("MONGO_URL kiritilmagan — API vaqtincha DB'siz ishlaydi.");
    return;
  }

  if (isConnecting || mongoose.connection.readyState === 1) {
    return;
  }

  isConnecting = true;

  try {
    await mongoose.connect(MONGO_URL, {
      serverSelectionTimeoutMS: 10000,
      connectTimeoutMS: 10000,
    });
    // Eski muddati o'tgan sold_24h qulflarni tekshirish uchun indeks sinxronizatsiyasi
    await Order.syncIndexes().catch((err) =>
      console.warn("Index sync ogohlantirishi:", err.message)
    );
  } catch (err) {
    console.error("MongoDB ulanishda xato (qayta uriniladi):", err.message);
    if (!retryTimer) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connectMongoWithRetry();
      }, RETRY_DELAY_MS);
    }
  } finally {
    isConnecting = false;
  }
}

function isDbReady(res) {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({
      error: "Ma'lumotlar bazasi vaqtincha ulanmagan. Birozdan so'ng urinib ko'ring.",
    });
    return false;
  }
  return true;
}

function isAuthorizedAdmin(req) {
  const headerToken = String(req.headers["x-admin-token"] || "").trim();
  const bodyToken = String(req.body?.adminToken || "").trim();
  const providedToken = headerToken || bodyToken;

  if (ADMIN_TOKEN) {
    return providedToken === ADMIN_TOKEN;
  }

  const adminId = String(req.headers["x-admin-id"] || req.body?.adminId || "").trim();
  return Boolean(ADMIN_ID) && adminId === ADMIN_ID;
}

let bot = null;
if (BOT_TOKEN) {
  bot = new TelegramBot(BOT_TOKEN, { polling: true });

  bot.on("polling_error", (err) => {
    console.error("Telegram polling xato:", err.message);
  });

  bot.onText(/\/start/, (msg) => {
    bot
      .sendMessage(
        msg.chat.id,
        `MVVSHOP (CPM2) ga xush kelibsiz!\nAdmin: ${ADMIN_USERNAME}\nEslatma: buyurtma tasdiqlansa 24 soatlik "Sotildi" qulfi qo'yiladi; muammo bo'lsa kutish yoki qaytarish tartibi amal qiladi.`
      )
      .catch((err) => console.error("Start xabar xato:", err.message));
  });
}

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    admin: ADMIN_USERNAME,
    dbConnected: mongoose.connection.readyState === 1,
    readyState: mongoose.connection.readyState,
  });
});

app.get("/", (_req, res) => {
  const indexPath = path.join(__dirname, "index.html");
  if (!fs.existsSync(indexPath)) {
    return res.status(404).json({ error: "index.html topilmadi." });
  }
  return res.sendFile(indexPath);
});

app.get("/api/orders", async (_req, res) => {
  if (!isDbReady(res)) return;

  try {
    const now = new Date();
    const orders = await Order.find().sort({ createdAt: -1 }).lean();
    const normalized = orders.map((o) => ({
      ...o,
      isSoldLocked: Boolean(
        o.status === "sold_24h" && o.soldUntil && new Date(o.soldUntil) > now
      ),
    }));
    return res.json(normalized);
  } catch (err) {
    console.error("GET /api/orders error:", err);
    return res.status(500).json({
      error: "Buyurtmalarni yuklashda xato.",
      details: err.message,
      code: err.code || null,
    });
  }
});

app.post("/api/orders", async (req, res) => {
  if (!isDbReady(res)) return;

  try {
    const { itemId, itemName, category, priceSom, buyerId, buyerUsername } = req.body || {};
    const cleanItemId = String(itemId || "").trim();
    if (!cleanItemId) {
      return res.status(400).json({ error: "itemId majburiy." });
    }

    const numericPrice = Number(priceSom);
    if (priceSom !== undefined && (!Number.isFinite(numericPrice) || numericPrice < 0)) {
      return res.status(400).json({ error: "priceSom noto'g'ri." });
    }

    const now = new Date();
    const activeLock = await Order.findOne({
      itemId: cleanItemId,
      status: "sold_24h",
      soldUntil: { $gt: now },
    }).lean();

    if (activeLock) {
      return res.status(409).json({
        error: "Bu pozitsiya 24 soatlik 'Sotildi' qulfida.",
        soldUntil: activeLock.soldUntil,
        notice: "Kutish yoki qaytarish bo'yicha admin bilan bog'laning.",
      });
    }

    const cleanBuyerUsername = String(buyerUsername || "")
      .trim()
      .replace(/^@+/, "");

    const order = await Order.create({
      itemId: cleanItemId,
      itemName: String(itemName || "").trim(),
      category: String(category || "").trim(),
      priceSom: Number.isFinite(numericPrice) ? numericPrice : 0,
      buyerId: String(buyerId || "").trim(),
      buyerUsername: cleanBuyerUsername,
      status: "pending",
    });

    if (bot && ADMIN_ID) {
      const buyerLabel = order.buyerUsername
        ? `@${order.buyerUsername}`
        : order.buyerId || "noma'lum";

      await bot
        .sendMessage(
          ADMIN_ID,
          `Yangi buyurtma #${order._id}\nMahsulot: ${order.itemName} (${order.category})\nNarx: ${order.priceSom} so'm\nXaridor: ${buyerLabel}\nTasdiqlash: POST /api/orders/${order._id}/approve`
        )
        .catch((err) => console.error("Admin TG xabar xato:", err.message));
    }

    return res.status(201).json({
      order,
      notice:
        "Chek tekshirilgach admin tasdiqlaydi; muammo bo'lsa kutish yoki qaytarish tartibi amal qiladi.",
    });
  } catch (err) {
    console.error("POST /api/orders error:", err);
    return res.status(500).json({
      error: "Buyurtma yaratishda xato.",
      details: err.message,
    });
  }
});

app.post("/api/orders/:id/approve", async (req, res) => {
  if (!isDbReady(res)) return;

  try {
    if (!isAuthorizedAdmin(req)) {
      return res.status(403).json({ error: "Faqat admin tasdiqlashi mumkin." });
    }

    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Noto'g'ri buyurtma ID." });
    }

    const existing = await Order.findById(req.params.id).lean();
    if (!existing) {
      return res.status(404).json({ error: "Buyurtma topilmadi." });
    }

    const now = new Date();
    const conflict = await Order.findOne({
      _id: { $ne: existing._id },
      itemId: existing.itemId,
      status: "sold_24h",
      soldUntil: { $gt: now },
    }).lean();

    if (conflict) {
      return res.status(409).json({
        error: "Ushbu mahsulotda allaqachon faol 24 soatlik qulf mavjud.",
        soldUntil: conflict.soldUntil,
      });
    }

    const soldUntil = new Date(Date.now() + LOCK_MS);
    const order = await Order.findByIdAndUpdate(
      req.params.id,
      { $set: { status: "sold_24h", soldUntil } },
      { new: true, runValidators: true }
    );

    if (bot && order.buyerId) {
      await bot
        .sendMessage(
          order.buyerId,
          `Buyurtmangiz (${order.itemName}) tasdiqlandi. 24 soatlik "Sotildi" qulfi faollashdi.`
        )
        .catch((err) => console.error("Xaridor TG xabar xato:", err.message));
    }

    return res.json({ order });
  } catch (err) {
    if (err && err.code === 11000) {
      return res.status(409).json({
        error: "Ushbu mahsulot allaqachon tasdiqlangan (qulf faol).",
      });
    }
    console.error("POST /api/orders/:id/approve error:", err);
    return res.status(500).json({
      error: "Tasdiqlashda xato.",
      details: err.message,
    });
  }
});

// JSON parse xatolarini chiroyli qaytarish
app.use((err, _req, res, _next) => {
  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Noto'g'ri JSON format." });
  }
  console.error("Express xato:", err);
  return res.status(500).json({ error: "Ichki server xatosi." });
});

async function shutdown(signal) {
  console.log(`${signal} qabul qilindi, server yopilyapti...`);
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (bot) {
    await bot.stopPolling().catch(() => {});
  }
  await mongoose.connection.close().catch(() => {});
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Rejection:", reason);
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err.message);
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`MVVSHOP server ${PORT} portda ishlayapti`);
  connectMongoWithRetry();
});
