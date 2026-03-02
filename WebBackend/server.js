const net = require("net");
const path = require("path");
const crypto = require("crypto");
const http = require("http");
const express = require("express");
const { WebSocketServer } = require("ws");

const WEB_PORT = Number(process.env.PORT || 4000);
const TCP_HOST = process.env.TCP_HOST || "127.0.0.1";
const TCP_PORT = Number(process.env.TCP_PORT || 8080);
const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN || "*";
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
const ENABLE_TCP_BRIDGE = String(process.env.ENABLE_TCP_BRIDGE || "false").toLowerCase() === "true";

const app = express();
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", FRONTEND_ORIGIN);
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Token");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});
app.use(express.json());
app.use(express.static(path.join(__dirname, "..", "Frontend")));

const sessions = new Map();
const emergencies = new Map();
const wsClients = new Map();
let nextEmergencyId = 1;

const tcpClient = new net.Socket();
let tcpConnected = false;
let tcpBuffer = "";

function nowIso() {
  return new Date().toISOString();
}

function getPublicBaseUrl(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
  const host = req.headers["x-forwarded-host"] || req.headers.host || `localhost:${WEB_PORT}`;
  const proto = req.headers["x-forwarded-proto"] || req.protocol || "http";
  return `${proto}://${host}`;
}

function extractToken(req) {
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Bearer ")) {
    return auth.slice(7);
  }
  return req.headers["x-token"] || "";
}

function auth(req, res, next) {
  const token = extractToken(req);
  if (!token || !sessions.has(token)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  req.token = token;
  req.user = sessions.get(token);
  next();
}

function requireRole(allowed) {
  return (req, res, next) => {
    if (!allowed.includes(req.user.role)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    next();
  };
}

function wsBroadcast(message, allowedRoles = null) {
  const payload = JSON.stringify(message);
  for (const [socket, meta] of wsClients.entries()) {
    if (socket.readyState !== 1) continue;
    if (allowedRoles && !allowedRoles.includes(meta.role)) continue;
    socket.send(payload);
  }
}

function getEmergencyList() {
  return Array.from(emergencies.values()).sort((a, b) => b.id - a.id);
}

function ensureTcpConnected() {
  if (!ENABLE_TCP_BRIDGE) return;
  if (tcpConnected) return;
  tcpClient.connect(TCP_PORT, TCP_HOST);
}

function tcpSendLine(line) {
  if (!tcpConnected) return;
  tcpClient.write(`${line}\n`);
}

function registerEmergency({ type, message, location, victim, priority }) {
  const id = nextEmergencyId++;
  const emergency = {
    id,
    type,
    message,
    location,
    victim,
    priority,
    status: "ACTIVE",
    assignedResponder: "",
    createdAt: nowIso(),
    updatedAt: nowIso(),
    chat: []
  };

  emergencies.set(id, emergency);
  return emergency;
}

function addCaseChat(caseId, sender, role, text) {
  const emergency = emergencies.get(caseId);
  if (!emergency) return null;

  const entry = {
    timestamp: nowIso(),
    sender,
    role,
    text
  };
  emergency.chat.push(entry);
  emergency.updatedAt = nowIso();
  return { emergency, entry };
}

app.post("/api/login", (req, res) => {
  const username = (req.body.username || "").toString().trim();
  let role = (req.body.role || "CITIZEN").toString().trim().toUpperCase();

  if (!username) {
    res.status(400).json({ error: "Username is required" });
    return;
  }

  if (!["CITIZEN", "RESPONDER", "ADMIN"].includes(role)) {
    role = "CITIZEN";
  }

  const token = crypto.randomBytes(16).toString("hex");
  sessions.set(token, { username, role, createdAt: nowIso() });

  const wsUrl = getPublicBaseUrl(req).replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
  res.json({ token, username, role, wsUrl });
});

app.get("/api/bootstrap", auth, (req, res) => {
  const emergencyList = getEmergencyList();
  const respondersOnline = Array.from(sessions.values())
    .filter((u) => u.role === "RESPONDER")
    .map((u) => u.username);

  res.json({
    user: req.user,
    tcpConnected,
    emergencies: emergencyList,
    respondersOnline
  });
});

app.post("/api/emergencies", auth, requireRole(["CITIZEN", "RESPONDER", "ADMIN"]), (req, res) => {
  const type = (req.body.type || "MEDICAL").toString().trim().toUpperCase();
  const location = (req.body.location || "Unknown location").toString().trim();
  const message = (req.body.message || "").toString().trim();
  const isSOS = Boolean(req.body.sos);

  if (!message) {
    res.status(400).json({ error: "Emergency message is required" });
    return;
  }

  const emergency = registerEmergency({
    type,
    location,
    message,
    victim: req.user.username,
    priority: "HIGH"
  });

  const tcpAlert = `EMERGENCY ${isSOS ? "SOS" : "ALERT"} CASE#${emergency.id} TYPE:${type} LOCATION:${location} MSG:${message}`;
  tcpSendLine(tcpAlert);

  wsBroadcast({ type: "emergency_created", emergency });
  wsBroadcast({ type: "system", level: "info", text: `New emergency case #${emergency.id} created.` });

  res.status(201).json({ emergency });
});

app.get("/api/emergencies", auth, (req, res) => {
  res.json({ emergencies: getEmergencyList() });
});

app.post("/api/emergencies/:id/chat", auth, (req, res) => {
  const id = Number(req.params.id);
  const text = (req.body.text || "").toString().trim();
  if (!text) {
    res.status(400).json({ error: "Chat text is required" });
    return;
  }

  if (!emergencies.has(id)) {
    res.status(404).json({ error: "Case not found" });
    return;
  }

  const result = addCaseChat(id, req.user.username, req.user.role, text);
  if (!result) {
    res.status(404).json({ error: "Case not found" });
    return;
  }

  const { emergency, entry } = result;
  const tcpLine = `CASE#${id} CHAT ${req.user.role}:${req.user.username} ${text}`;
  tcpSendLine(tcpLine);

  wsBroadcast({ type: "case_chat", caseId: id, chat: entry });
  wsBroadcast({ type: "emergency_updated", emergency });

  res.json({ emergency, chat: entry });
});

app.post("/api/emergencies/:id/assign", auth, requireRole(["ADMIN"]), (req, res) => {
  const id = Number(req.params.id);
  const responder = (req.body.responder || "").toString().trim();

  if (!responder) {
    res.status(400).json({ error: "Responder is required" });
    return;
  }

  const emergency = emergencies.get(id);
  if (!emergency) {
    res.status(404).json({ error: "Case not found" });
    return;
  }

  emergency.assignedResponder = responder;
  emergency.updatedAt = nowIso();
  tcpSendLine(`CASE#${id} ASSIGNED_TO ${responder}`);

  wsBroadcast({ type: "emergency_updated", emergency });
  wsBroadcast({ type: "system", level: "info", text: `Case #${id} assigned to ${responder}` });

  res.json({ emergency });
});

app.post("/api/emergencies/:id/resolve", auth, requireRole(["ADMIN", "RESPONDER"]), (req, res) => {
  const id = Number(req.params.id);
  const emergency = emergencies.get(id);
  if (!emergency) {
    res.status(404).json({ error: "Case not found" });
    return;
  }

  emergency.status = "RESOLVED";
  emergency.updatedAt = nowIso();
  tcpSendLine(`CASE#${id} RESOLVED BY ${req.user.username}`);

  wsBroadcast({ type: "emergency_updated", emergency });
  wsBroadcast({ type: "system", level: "warn", text: `Case #${id} marked RESOLVED by ${req.user.username}` });

  res.json({ emergency });
});

app.get("/api/responders", auth, (req, res) => {
  const responders = Array.from(sessions.values())
    .filter((u) => u.role === "RESPONDER")
    .map((u) => u.username);
  res.json({ responders });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
  let session = null;

  ws.on("message", (raw) => {
    let payload = null;
    try {
      payload = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (payload.action === "auth") {
      const token = (payload.token || "").toString();
      if (!sessions.has(token)) {
        ws.send(JSON.stringify({ type: "auth_error", message: "Invalid token" }));
        return;
      }

      session = sessions.get(token);
      wsClients.set(ws, session);
      ws.send(JSON.stringify({ type: "auth_ok", user: session }));
      ws.send(JSON.stringify({ type: "snapshot", emergencies: getEmergencyList() }));
      return;
    }

    if (!session) return;

    if (payload.action === "chat") {
      const caseId = Number(payload.caseId);
      const text = (payload.text || "").toString().trim();
      if (!caseId || !text || !emergencies.has(caseId)) return;

      const result = addCaseChat(caseId, session.username, session.role, text);
      if (!result) return;

      const { emergency, entry } = result;
      tcpSendLine(`CASE#${caseId} CHAT ${session.role}:${session.username} ${text}`);
      wsBroadcast({ type: "case_chat", caseId, chat: entry });
      wsBroadcast({ type: "emergency_updated", emergency });
    }
  });

  ws.on("close", () => {
    wsClients.delete(ws);
  });
});

function scheduleReconnect() {
  setTimeout(() => {
    ensureTcpConnected();
  }, 1200);
}

tcpClient.on("connect", () => {
  if (!ENABLE_TCP_BRIDGE) return;
  tcpConnected = true;
  tcpSendLine("/name WebBackend");
  tcpSendLine("/role ADMIN");
  tcpSendLine("/location ControlRoom");
  wsBroadcast({ type: "tcp_status", connected: true });
  console.log("Connected to C++ TCP server");
});

tcpClient.on("error", (err) => {
  if (!ENABLE_TCP_BRIDGE) return;
  tcpConnected = false;
  wsBroadcast({ type: "tcp_status", connected: false });
  console.log("TCP bridge error:", err.message);
});

tcpClient.on("close", () => {
  if (!ENABLE_TCP_BRIDGE) return;
  tcpConnected = false;
  wsBroadcast({ type: "tcp_status", connected: false });
  console.log("TCP bridge closed, retrying...");
  scheduleReconnect();
});

tcpClient.on("data", (data) => {
  if (!ENABLE_TCP_BRIDGE) return;
  tcpBuffer += data.toString();

  while (true) {
    const nl = tcpBuffer.indexOf("\n");
    if (nl === -1) break;
    const line = tcpBuffer.slice(0, nl).trim();
    tcpBuffer = tcpBuffer.slice(nl + 1);
    if (!line) continue;

    let payload = null;
    try {
      payload = JSON.parse(line);
    } catch {
      payload = { type: "tcp_text", text: line, timestamp: nowIso() };
    }

    wsBroadcast({ type: "tcp_event", payload });
  }
});

server.listen(WEB_PORT, () => {
  console.log(`Web backend listening on port ${WEB_PORT}`);
  if (ENABLE_TCP_BRIDGE) {
    ensureTcpConnected();
  } else {
    console.log("TCP bridge is disabled (ENABLE_TCP_BRIDGE=false).");
  }
});
