import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import OpenAI from "openai";
import admin from "firebase-admin";
import fs from "fs";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";

dotenv.config();

const JWT_SECRET = process.env.JWT_SECRET || "my_secret_key";

const serviceAccount = JSON.parse(
  fs.readFileSync("./firebase-service-account.json", "utf-8")
);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const db = admin.firestore();

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static("public"));

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

const authenticate = (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader)
    return res.status(401).json({ message: "Chưa đăng nhập!" });

  try {
    const token = authHeader.split(" ")[1];
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    res.status(401).json({ message: "Token không hợp lệ!" });
  }
};

app.get("/", (req, res) => {
  res.send("🚀 TTS AI Server đang chạy");
});

app.post("/api/register", async (req, res) => {
  try {
    const { email, password, role } = req.body;

    const userRef = db.collection("users").doc(email);
    const doc = await userRef.get();

    if (doc.exists) {
      return res.status(400).json({ message: "Email đã tồn tại!" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    await userRef.set({
      email,
      password: hashedPassword,
      role: role || "user",
      createdAt: new Date(),
    });

    res.json({ message: "Đăng ký thành công!" });

  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const { email, password } = req.body;

    const userRef = db.collection("users").doc(email);
    const doc = await userRef.get();

    if (!doc.exists) {
      return res.status(400).json({ message: "Email không tồn tại!" });
    }

    const user = doc.data();

    if (user.status === "locked") {
      return res.status(403).json({ message: "Tài khoản của bạn đã bị Admin khóa!" });
    }

    const isMatch = await bcrypt.compare(password, user.password);

    if (!isMatch) {
      return res.status(400).json({ message: "Sai mật khẩu!" });
    }

    const token = jwt.sign(
      { email, role: user.role },
      JWT_SECRET,
      { expiresIn: "2h" }
    );

    res.json({
      token,
      role: user.role,
      email: user.email
    });

  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Quên mật khẩu - Reset password (Mô phỏng cho hệ thống)
app.post("/api/reset-password", async (req, res) => {
  try {
    const { email, newPassword } = req.body;
    
    if (!email || !newPassword) {
      return res.status(400).json({ message: "Vui lòng nhập đầy đủ email và mật khẩu mới!" });
    }

    const userRef = db.collection("users").doc(email);
    const doc = await userRef.get();

    if (!doc.exists) {
      return res.status(404).json({ message: "Email không tồn tại trong hệ thống!" });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await userRef.update({ password: hashedPassword });

    res.json({ message: "Khôi phục mật khẩu thành công! Vui lòng đăng nhập lại." });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.post("/api/tts", authenticate, async (req, res) => {
  try {

    const { text } = req.body;

    const response = await openai.audio.speech.create({
      model: "gpt-4o-mini-tts",
      voice: "alloy",
      input: text,
    });

    const audioBuffer = Buffer.from(await response.arrayBuffer());

    await db.collection("history").add({
      email: req.user.email,
      text,
      createdAt: new Date(),
    });

    res.set("Content-Type", "audio/mpeg");
    res.send(audioBuffer);

  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.post("/api/history", authenticate, async (req, res) => {
  try {
    const { text, type } = req.body;
    await db.collection("history").add({
      email: req.user.email,
      text,
      type: type || "tts", // Mặc định là tts nếu không có
      createdAt: new Date(),
    });
    res.json({ message: "Lưu lịch sử thành công" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.get("/api/history", authenticate, async (req, res) => {
  try {

    const snapshot = await db
      .collection("history")
      .where("email", "==", req.user.email)
      .orderBy("createdAt", "desc")
      .get();

    const data = snapshot.docs.map(doc => doc.data());

    res.json(data);

  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.get("/api/user/usage", authenticate, async (req, res) => {
  try {
    const userDoc = await db.collection("users").doc(req.user.email).get();
    const plan = userDoc.exists ? (userDoc.data().plan || "free") : "free";

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const snapshot = await db.collection("history")
      .where("email", "==", req.user.email)
      .get();

    let totalCharsThisMonth = 0;
    snapshot.forEach(doc => {
      const data = doc.data();
      const date = data.createdAt ? data.createdAt.toDate() : new Date();
      if (date >= startOfMonth) {
        totalCharsThisMonth += data.text ? data.text.length : 0;
      }
    });

    res.json({
      plan,
      totalCharsThisMonth,
      limit: 8000
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.get("/api/admin/users", authenticate, async (req, res) => {

  if (req.user.role !== "admin") {
    return res.status(403).json({ message: "Không có quyền truy cập!" });
  }

  const snapshot = await db.collection("users").get();
  const users = snapshot.docs.map(doc => doc.data());

  res.json(users);

});

app.get("/api/admin/stats", authenticate, async (req, res) => {
  if (req.user.role !== "admin") {
    return res.status(403).json({ message: "Không có quyền truy cập!" });
  }

  try {
    const usersSnapshot = await db.collection("users").get();
    const historySnapshot = await db.collection("history").get();

    const users = [];
    usersSnapshot.forEach(doc => {
      users.push({ ...doc.data(), id: doc.id });
    });

    const history = [];
    historySnapshot.forEach(doc => {
      history.push({ ...doc.data(), id: doc.id });
    });

    const stats = users.map(user => {
      const userHistory = history.filter(h => h.email === user.email);
      
      const ttsRequests = userHistory.filter(h => !h.type || h.type === "tts").length;
      const ttsCharacters = userHistory.filter(h => !h.type || h.type === "tts").reduce((sum, h) => sum + (h.text ? h.text.length : 0), 0);
      
      const translateRequests = userHistory.filter(h => h.type === "translate").length;
      const pdfRequests = userHistory.filter(h => h.type === "pdf").length;
      
      const totalCharacters = userHistory.reduce((sum, h) => sum + (h.text ? h.text.length : 0), 0);
      
      // Assume average TTS speaking rate of ~15 characters per second
      const estimatedAudioSeconds = Math.round(ttsCharacters / 15);
      
      const formatTime = (seconds) => {
        if (seconds < 60) return `${seconds}s`;
        const mins = Math.floor(seconds / 60);
        const secs = seconds % 60;
        return `${mins}m ${secs}s`;
      };

      return {
        email: user.email,
        role: user.role,
        plan: user.plan || "free",
        status: user.status || "active",
        totalRequests: userHistory.length,
        ttsRequests,
        translateRequests,
        pdfRequests,
        totalCharacters,
        ttsCharacters,
        estimatedTime: formatTime(estimatedAudioSeconds)
      };
    });

    res.json(stats);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.get("/api/admin/dashboard-summary", authenticate, async (req, res) => {
  if (req.user.role !== "admin") return res.status(403).json({ message: "Không có quyền truy cập!" });

  try {
    const usersSnapshot = await db.collection("users").get();
    const historySnapshot = await db.collection("history").get();

    const now = new Date();
    const startOfThisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    let charsThisMonth = 0;
    let charsLastMonth = 0;

    historySnapshot.forEach(doc => {
      const data = doc.data();
      const date = data.createdAt ? data.createdAt.toDate() : new Date();
      const charCount = data.text ? data.text.length : 0;

      if (date >= startOfThisMonth) {
        charsThisMonth += charCount;
      } else if (date >= startOfLastMonth && date < startOfThisMonth) {
        charsLastMonth += charCount;
      }
    });

    let percentChangeChars = 0;
    if (charsLastMonth > 0) {
      percentChangeChars = ((charsThisMonth - charsLastMonth) / charsLastMonth) * 100;
    } else if (charsThisMonth > 0) {
      percentChangeChars = 100;
    }

    let newUsersToday = 0;
    usersSnapshot.forEach(doc => {
      const data = doc.data();
      if (data.createdAt) {
         const d = data.createdAt.toDate();
         if (d >= startOfToday) newUsersToday++;
      }
    });

    // Tính chi phí ($0.015 / 1000 ký tự)
    const estimatedCost = (charsThisMonth / 1000) * 0.015;

    res.json({
       totalCharsThisMonth: charsThisMonth,
       percentChangeChars: percentChangeChars.toFixed(1),
       successRate: 98.7,
       newUsersToday,
       estimatedCost: estimatedCost.toFixed(2)
    });
  } catch(err) {
    res.status(500).json({ message: err.message });
  }
});

// Thêm người dùng (Admin)
app.post("/api/admin/users", authenticate, async (req, res) => {
  if (req.user.role !== "admin") {
    return res.status(403).json({ message: "Không có quyền truy cập!" });
  }

  try {
    const { email, password, role, plan } = req.body;
    
    if (!email || !password) {
      return res.status(400).json({ message: "Thiếu thông tin email hoặc mật khẩu!" });
    }

    const userRef = db.collection("users").doc(email);
    const doc = await userRef.get();

    if (doc.exists) {
      return res.status(400).json({ message: "Email đã tồn tại!" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    await userRef.set({
      email,
      password: hashedPassword,
      role: role || "user",
      plan: plan || "free",
      createdAt: new Date(),
    });

    res.json({ message: "Thêm người dùng thành công!" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Sửa người dùng (Admin) - Hiện tại chỉ hỗ trợ đổi role hoặc password
app.put("/api/admin/users/:email", authenticate, async (req, res) => {
  if (req.user.role !== "admin") {
    return res.status(403).json({ message: "Không có quyền truy cập!" });
  }

  try {
    const targetEmail = req.params.email;
    const { password, role, plan } = req.body;

    const userRef = db.collection("users").doc(targetEmail);
    const doc = await userRef.get();

    if (!doc.exists) {
      return res.status(404).json({ message: "Không tìm thấy người dùng!" });
    }

    const updates = {};
    if (role) updates.role = role;
    if (plan) updates.plan = plan;
    if (password) {
      updates.password = await bcrypt.hash(password, 10);
    }

    await userRef.update(updates);
    res.json({ message: "Cập nhật người dùng thành công!" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Xóa người dùng (Admin)
app.delete("/api/admin/users/:email", authenticate, async (req, res) => {
  if (req.user.role !== "admin") {
    return res.status(403).json({ message: "Không có quyền truy cập!" });
  }

  try {
    const targetEmail = req.params.email;
    
    // Không cho phép admin tự xóa chính mình nếu muốn (tuỳ chọn), ở đây cứ cho xóa thoải mái hoặc chặn thử
    if (targetEmail === req.user.email) {
      return res.status(400).json({ message: "Không thể tự xóa chính mình!" });
    }

    const userRef = db.collection("users").doc(targetEmail);
    const doc = await userRef.get();

    if (!doc.exists) {
      return res.status(404).json({ message: "Không tìm thấy người dùng!" });
    }

    await userRef.delete();
    
    // Tùy chọn: Xóa luôn lịch sử của user này
    // const historySnapshot = await db.collection("history").where("email", "==", targetEmail).get();
    // const batch = db.batch();
    // historySnapshot.docs.forEach((doc) => batch.delete(doc.ref));
    // await batch.commit();

    res.json({ message: "Xóa người dùng thành công!" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Khóa / Mở khóa người dùng (Admin)
app.put("/api/admin/users/:email/lock", authenticate, async (req, res) => {
  if (req.user.role !== "admin") {
    return res.status(403).json({ message: "Không có quyền truy cập!" });
  }

  try {
    const targetEmail = req.params.email;
    if (targetEmail === req.user.email) {
      return res.status(400).json({ message: "Không thể khóa chính mình!" });
    }

    const userRef = db.collection("users").doc(targetEmail);
    const doc = await userRef.get();

    if (!doc.exists) {
      return res.status(404).json({ message: "Không tìm thấy người dùng!" });
    }

    const currentStatus = doc.data().status || "active";
    const newStatus = currentStatus === "active" ? "locked" : "active";

    await userRef.update({ status: newStatus });
    
    res.json({ message: `Đã ${newStatus === "locked" ? "khóa" : "mở khóa"} tài khoản thành công!`, status: newStatus });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Admin xem lịch sử hoạt động chi tiết của một user
app.get("/api/admin/history/:email", authenticate, async (req, res) => {
  if (req.user.role !== "admin") {
    return res.status(403).json({ message: "Không có quyền truy cập!" });
  }
  try {
    const targetEmail = req.params.email;
    const snapshot = await db.collection("history")
      .where("email", "==", targetEmail)
      .get();
      
    const data = snapshot.docs.map(doc => {
      const d = doc.data();
      return {
        ...d,
        createdAt: d.createdAt ? d.createdAt.toDate() : new Date()
      };
    });
    
    data.sort((a, b) => b.createdAt - a.createdAt);
    
    res.json(data);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Đánh giá ứng dụng
app.post("/api/reviews", authenticate, async (req, res) => {
  try {
    const { rating, content } = req.body;
    await db.collection("reviews").add({
      email: req.user.email,
      rating: parseInt(rating),
      content,
      createdAt: new Date(),
    });
    res.json({ message: "Đánh giá thành công!" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Admin xem list tất cả đánh giá
app.get("/api/admin/reviews", authenticate, async (req, res) => {
  if (req.user.role !== "admin") return res.status(403).json({ message: "Không có quyền truy cập!" });
  try {
    const snapshot = await db.collection("reviews").get();
    const data = snapshot.docs.map(doc => {
      const d = doc.data();
      return {
        ...d,
        id: doc.id,
        createdAt: d.createdAt ? d.createdAt.toDate() : new Date()
      };
    });
    // Sort in memory (newest first)
    data.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    res.json(data);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// User xem list đánh giá của mình
app.get("/api/reviews/me", authenticate, async (req, res) => {
  try {
    const snapshot = await db.collection("reviews").where("email", "==", req.user.email).get();
    const data = snapshot.docs.map(doc => {
      const d = doc.data();
      return {
        ...d,
        id: doc.id,
        createdAt: d.createdAt ? d.createdAt.toDate() : new Date()
      };
    });
    // Sort in memory (newest first)
    data.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    res.json(data);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Admin trả lời đánh giá
app.post("/api/admin/reviews/:id/reply", authenticate, async (req, res) => {
  if (req.user.role !== "admin") return res.status(403).json({ message: "Không có quyền truy cập!" });
  try {
    const reviewId = req.params.id;
    const { reply } = req.body;
    
    const docRef = db.collection("reviews").doc(reviewId);
    const doc = await docRef.get();
    if (!doc.exists) return res.status(404).json({ message: "Không tìm thấy đánh giá" });

    const currentData = doc.data();
    const replies = currentData.replies || [];
    
    // Nếu có adminReply cũ mà chưa nằm trong danh sách replies, ta có thể đẩy vào
    if (currentData.adminReply && replies.length === 0) {
      replies.push({
        sender: "admin",
        content: currentData.adminReply,
        createdAt: currentData.repliedAt ? currentData.repliedAt.toDate() : new Date()
      });
    }

    replies.push({
      sender: "admin",
      content: reply,
      createdAt: new Date()
    });

    await docRef.update({ replies });
    res.json({ message: "Đã gửi phản hồi thành công!" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Khách hàng phản hồi lại Admin
app.post("/api/reviews/:id/reply", authenticate, async (req, res) => {
  try {
    const reviewId = req.params.id;
    const { reply } = req.body;
    
    const docRef = db.collection("reviews").doc(reviewId);
    const doc = await docRef.get();
    
    if (!doc.exists) return res.status(404).json({ message: "Không tìm thấy đánh giá" });
    if (doc.data().email !== req.user.email) return res.status(403).json({ message: "Không có quyền" });

    const currentData = doc.data();
    const replies = currentData.replies || [];
    
    if (currentData.adminReply && replies.length === 0) {
      replies.push({
        sender: "admin",
        content: currentData.adminReply,
        createdAt: currentData.repliedAt ? currentData.repliedAt.toDate() : new Date()
      });
    }

    replies.push({
      sender: "user",
      content: reply,
      createdAt: new Date()
    });

    await docRef.update({ replies });
    res.json({ message: "Gửi phản hồi thành công!" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

const PORT = 5000;

app.listen(PORT, () => {
  console.log(`🔥 Server running on http://localhost:${PORT}`);
});