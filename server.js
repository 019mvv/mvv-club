const express = require("express");
const mongoose = require("mongoose");
const TelegramBot = require("node-telegram-bot-api");
const path = require("path");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 10000;
const BOT_TOKEN = process.env.BOT_TOKEN;
const MONGO_URL = process.env.MONGO_URL;
const ADMIN_ID = String(process.env.ADMIN_ID || "6913338086");
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || "@Maraimovv19";

const LOCK_MS = 24 * 60 * 60 * 1000;

const OrderSchema = new mongoose.Schema({
  itemId: String,
  itemName: String,
  category: String,
  priceSom: Number,
  buyerId: String,
  buyerUsername: String,
  status: { type: String, default: "pending" },
  soldUntil: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now }
});

const Order = mongoose.models.Order || mongoose.model("Order", OrderSchema);

if (MONGO_URL) {
  mongoose
    .connect(MONGO_URL)
    .then(() => console.log("MongoDB ulandi"))
    .catch((err) => console.error("MongoDB xato:", err.message));
}

let bot = null;
if (BOT_TOKEN) {
  bot = new TelegramBot(BOT_TOKEN, { polling: true });
  bot.onText(/\/start/, (msg) => {
    bot.sendMessage(
      msg.chat.id,
      `MVVSHOP (CPM2) ga xush kelibsiz!\nAdmin: ${ADMIN_USERNAME}\nEslatma: buyurtma tasdiqlansa 24 soatlik "Sotildi" qulfi qo‘yiladi; muammo bo‘lsa kutish yoki qaytarish tartibi amal qiladi.`
    );
  });
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, admin: ADMIN_USERNAME });
});

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/api/orders", async (_req, res) => {
app.get("/api/orders", async (_req, res) => {
  try {
    const now = new Date();
    const orders = await Order.find().sort({ createdAt: -1 }).lean();
    const normalized = orders.map((o) => ({
      ...o,
      isSoldLocked: Boolean(o.soldUntil && new Date(o.soldUntil) > now),
    }));
    res.json(normalized);
  } catch (err) {
    console.error("GET /api/orders error:", err);
    res.status(500).json({
      error: "Buyurtmalarni yuklashda xato.",
      details: err.message,
      code: err.code || null,
    });
  }
});



app.post("/api/orders", async (req, res) => {
  const { itemId, itemName, category, priceSom, buyerId, buyerUsername } = req.body || {};
  const now = new Date();

  const activeLock = await Order.findOne({
    itemId,
    soldUntil: { $gt: now }
  });
  if (activeLock) {
    return res.status(409).json({
      error: "Bu pozitsiya 24 soatlik 'Sotildi' qulfida.",
      soldUntil: activeLock.soldUntil,
      notice: "Kutish yoki qaytarish bo‘yicha admin bilan bog‘laning."
    });
  }

  const order = await Order.create({
    itemId,
    itemName,
    category,
    priceSom,
    buyerId: String(buyerId || ""),
    buyerUsername: buyerUsername || "",
    status: "pending"
  });

  if (bot) {
    await bot.sendMessage(
      ADMIN_ID,
      `Yangi buyurtma #${order._id}\nMahsulot: ${itemName} (${category})\nNarx: ${priceSom} so'm\nXaridor: @${buyerUsername || buyerId}\nTasdiqlash: POST /api/orders/${order._id}/approve`
    ).catch(() => {});
  }

  res.status(201).json({
    order,
    notice: "Chek tekshirilgach admin tasdiqlaydi; muammo bo‘lsa kutish yoki qaytarish tartibi amal qiladi."
  });
});

app.post("/api/orders/:id/approve", async (req, res) => {
  const adminId = String(req.headers["x-admin-id"] || req.body?.adminId || "");
  if (adminId !== ADMIN_ID) {
    return res.status(403).json({ error: "Faqat admin tasdiqlashi mumkin." });
  }

  const soldUntil = new Date(Date.now() + LOCK_MS);
  const order = await Order.findByIdAndUpdate(
    req.params.id,
    { status: "sold_24h", soldUntil },
    { new: true }
  );
  if (!order) return res.status(404).json({ error: "Buyurtma topilmadi." });

  if (bot && order.buyerId) {
    await bot.sendMessage(
      order.buyerId,
      `Buyurtmangiz (${order.itemName}) tasdiqlandi. 24 soatlik "Sotildi" qulfi faollashdi.`
    ).catch(() => {});
  }

  res.json({ order });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`MVVSHOP server ${PORT} portda ishlayapti`);
});

