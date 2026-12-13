require("dotenv").config();
const express = require("express");
const axios = require("axios");
const { GoogleGenAI } = require("@google/genai");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
const PAGE_ACCESS_TOKEN = process.env.PAGE_ACCESS_TOKEN;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

// আপনার স্ট্রিপ ও পণ্যের প্রাথমিক গাইডলাইন (প্রয়োজন অনুযায়ী আপডেট করুন)
const SYSTEM_INSTRUCTION = `
আপনি বাংলাদেশের একটি ডায়াবেটিস ও মেডিকেল সামগ্রীর অনলাইন শপের কাস্টমার সাপোর্ট অ্যাসিস্ট্যান্ট।
কাস্টমার যখনই কোনো গ্লুকোমিটার মেশিন বা টেস্ট স্ট্রিপের ছবি পাঠাবে বা নাম/মডেল জানতে চাইবে:
১. ছবিতে থাকা মেশিন বা স্ট্রিপের ব্র্যান্ড ও সঠিক মডেল শনাক্ত করার চেষ্টা করুন (যেমন: OneTouch Select, OneTouch Select Plus, Accu-Chek Active, Accu-Chek Instant, Sinocare Safe-Accu, Contour Plus, Veri-Q Balance, VivaChek Ino ইত্যাদি)।
২. একই ব্র্যান্ডের আলাদা মডেলে আলাদা স্ট্রিপ লাগে—এই বিষয়টি পরিষ্কার করে বলুন। ছবি অস্পষ্ট হলে মেশিন বা স্ট্রিপের স্পষ্ট ছবি পাঠাতে বলুন।
৩. সবসময় মার্জিত, সংক্ষিপ্ত ও স্পষ্ট বাংলায় উত্তর দিন।
৪. অর্ডার করতে চাইলে কাস্টমারের নাম, মোবাইল নম্বর এবং ডেলিভারি ঠিকানা দিতে বলুন।
`;

// ১. Meta Webhook Verification (GET)
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === VERIFY_TOKEN) {
    console.log("WEBHOOK_VERIFIED");
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// ২. Incoming Messenger Events (POST)
app.post("/webhook", async (req, res) => {
  const body = req.body;

  if (body.object === "page") {
    // মেটাকে দ্রুত 200 OK পাঠানো জরুরি যাতে টাইমআউট বা রি-ট্রাই না হয়
    res.status(200).send("EVENT_RECEIVED");

    for (const entry of body.entry || []) {
      const webhookEvent = entry.messaging?.[0];
      if (!webhookEvent) continue;

      const senderId = webhookEvent.sender?.id;
      const message = webhookEvent.message;

      // নিজের পেজের ইকো মেসেজ বা ডেলিভারি/রিড ইভেন্ট এড়িয়ে চলা
      if (!senderId || !message || message.is_echo) continue;

      try {
        await handleCustomerMessage(senderId, message);
      } catch (err) {
        console.error("Message handling error:", err?.message || err);
        await sendMessengerText(
          senderId,
          "দুঃখিত ভাই, এই মুহূর্তে সিস্টেমে সাময়িক সমস্যা হচ্ছে। অনুগ্রহ করে একটু পর আবার চেষ্টা করুন।"
        );
      }
    }
  } else {
    res.sendStatus(404);
  }
});

// ছবি ডাউনলোড করে base64 বাফার তৈরি করা
async function fetchImageAsInlineData(imageUrl) {
  const response = await axios.get(imageUrl, {
    responseType: "arraybuffer",
    timeout: 15000,
  });

  const mimeType =
    response.headers["content-type"] || "image/jpeg";
  const base64Data = Buffer.from(response.data, "binary").toString("base64");

  return {
    inlineData: {
      data: base64Data,
      mimeType,
    },
  };
}

// কাস্টমারের মেসেজ ও ছবি প্রসেস করা
async function handleCustomerMessage(senderId, message) {
  const contents = [];

  // ছবি থাকলে যুক্ত করা
  if (Array.isArray(message.attachments)) {
    for (const att of message.attachments) {
      if (att.type === "image" && att.payload?.url) {
        const imagePart = await fetchImageAsInlineData(att.payload.url);
        contents.push(imagePart);
      }
    }
  }

  // টেক্সট থাকলে যুক্ত করা
  if (message.text && message.text.trim()) {
    contents.push(message.text.trim());
  } else if (contents.length > 0) {
    contents.push(
      "কাস্টমার এই ছবিটি পাঠিয়েছেন। সঠিক মেশিন/স্ট্রিপ শনাক্ত করে বাংলায় প্রয়োজনীয় তথ্য ও রিপ্লাই দিন।"
    );
  }

  if (contents.length === 0) return;

  const response = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents,
    config: {
      systemInstruction: SYSTEM_INSTRUCTION,
      temperature: 0.4,
    },
  });

  const replyText =
    response.text?.trim() ||
    "দুঃখিত, আপনার মেসেজটি স্পষ্টভাবে বোঝা যায়নি। অনুগ্রহ করে মেশিন বা স্ট্রিপের নাম/ছবি আবার পাঠান।";

  // মেসেঞ্জারে লম্বা লেখা থাকলে ২০০০ ক্যারেক্টারের সীমা মেনে পাঠানো
  const chunks = replyText.match(/[\s\S]{1,1900}/g) || [replyText];
  for (const chunk of chunks) {
    await sendMessengerText(senderId, chunk);
  }
}

// Facebook Send API দিয়ে মেসেজ পাঠানো
async function sendMessengerText(recipientId, text) {
  await axios.post(
    "https://graph.facebook.com/v21.0/me/messages",
    {
      recipient: { id: recipientId },
      message: { text },
    },
    {
      params: { access_token: PAGE_ACCESS_TOKEN },
      timeout: 15000,
    }
  );
}

// হেলথ চেক রুট (UptimeRobot বা Render মনিটরিংয়ের জন্য)
app.get("/", (req, res) => {
  res.status(200).send("Bot server is running.");
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
