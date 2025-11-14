/**
 * server.js
 * Single-file app:
 * - serves a tiny dashboard at /
 * - socket.io pushes QR / pairing code / status
 * - supports requesting pairing code (phone number)
 * - zips session and provides /session-download
 *
 * Notes:
 * - Stores auth in ./src/session
 * - Compatible with Baileys 6.7.x and 7.x RC (uses makeCacheableSignalKeyStore + useMultiFileAuthState)
 */

import express from "express";
import http from "http";
import { Server as IOServer } from "socket.io";
import fs from "fs";
import fse from "fs-extra";
import path from "path";
import Pino from "pino";
import archiver from "archiver";
import {
  default as makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  makeCacheableSignalKeyStore,
} from "@whiskeysockets/baileys";

const app = express();
const server = http.createServer(app);
const io = new IOServer(server);
const logger = Pino({ level: process.env.LOG_LEVEL || "info" });

app.use(express.json());
app.use(express.static("public")); // serves the dashboard html below if you put it in public/index.html

// If you don't have a public/index.html, the GET / below will return a tiny dashboard.
app.get("/", (req, res) => {
  // minimal dashboard if public/index.html missing
  if (fs.existsSync(path.join(process.cwd(), "public", "index.html"))) {
    return res.sendFile(path.join(process.cwd(), "public", "index.html"));
  }
  res.setHeader("content-type", "text/html");
  res.send(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>Mega-MD Dashboard</title></head>
<body style="font-family:system-ui,Segoe UI,Roboto,Arial;max-width:860px;margin:2rem auto">
  <h1>Mega-MD WhatsApp Dashboard</h1>
  <p>Status: <strong id="status">init</strong></p>
  <div id="qrWrap"></div>
  <div>
    <input id="phone" placeholder="+2567xxxxxxxx" />
    <button id="pairBtn">Request Pairing Code</button>
  </div>
  <div id="pairing"></div>
  <div style="margin-top:1rem">
    <button id="download">Download session zip</button>
    <button id="clear">Clear session files</button>
  </div>
  <hr/>
  <pre id="log" style="height:240px;overflow:auto;background:#111;color:#bfb;padding:0.5rem"></pre>

<script src="/socket.io/socket.io.js"></script>
<script>
  const s = io();
  const logEl = document.getElementById('log');
  const statusEl = document.getElementById('status');
  const qrWrap = document.getElementById('qrWrap');
  const pairingEl = document.getElementById('pairing');

  function addLog(msg){
    logEl.textContent = new Date().toLocaleTimeString() + " — " + msg + "\\n" + logEl.textContent;
  }

  s.on('connect', () => addLog('socket.io connected'));
  s.on('status', sText => { statusEl.textContent = sText; addLog('status: ' + sText); });
  s.on('qr', qr => {
    qrWrap.innerHTML = '';
    if(!qr) return;
    // show as data url (Baileys sends plain svg or base64 in some setups). Try to show as image or text.
    if(qr.startsWith('data:image')) {
      const img = document.createElement('img'); img.src = qr; img.alt='qr'; img.style.maxWidth='320px';
      qrWrap.appendChild(img);
    } else {
      const pre = document.createElement('pre'); pre.textContent = qr;
      qrWrap.appendChild(pre);
    }
    addLog('QR updated');
  });

  s.on('pairing.code', data => {
    pairingEl.innerHTML = '<strong>Pairing code:</strong> ' + (data?.code||'') + ' <small>(enter on phone)</small>';
    addLog('Pairing code received: ' + (data?.code||''));
  });

  s.on('pairing.status', st => addLog('Pairing status: ' + JSON.stringify(st)));

  document.getElementById('pairBtn').addEventListener('click', async () => {
    const phone = document.getElementById('phone').value.trim();
    if(!phone) return alert('Enter phone with country code, e.g. +2567xxxx');
    addLog('Requesting pairing code for ' + phone);
    const r = await fetch('/request-pairing', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({phone})});
    const j = await r.json();
    addLog('pair request result: ' + JSON.stringify(j));
  });

  document.getElementById('download').addEventListener('click', () => {
    window.location.href = '/session-download';
  });

  document.getElementById('clear').addEventListener('click', async () => {
    const res = await fetch('/clear-session', {method:'POST'});
    const j = await res.json(); addLog('clear-session: ' + JSON.stringify(j));
  });

  // message log streaming
  s.on('msg.log', d => addLog('msg: ' + d));
</script>
</body>
</html>`);
});

// helper to make sure folder exists
function ensureFolder(folder) {
  fse.mkdirpSync(folder);
}

// convert buffers recursively to base64-safe object (for saving)
function encodeBuffers(obj) {
  if (!obj || typeof obj !== "object") return obj;
  if (Buffer.isBuffer(obj)) return { type: "Buffer", data: obj.toString("base64") };
  if (obj.type === "Buffer" && obj.data !== undefined) {
    if (Array.isArray(obj.data)) return { type: "Buffer", data: Buffer.from(obj.data).toString("base64") };
    if (typeof obj.data === "string") return { type: "Buffer", data: obj.data };
  }
  const result = Array.isArray(obj) ? [] : {};
  for (const key of Object.keys(obj)) result[key] = encodeBuffers(obj[key]);
  return result;
}

function emptyFolder(folderPath) {
  if (!fs.existsSync(folderPath)) return;
  const files = fs.readdirSync(folderPath);
  for (const file of files) {
    const fullPath = path.join(folderPath, file);
    if (fs.lstatSync(fullPath).isFile()) fs.unlinkSync(fullPath);
  }
}

// Global socket reference (keeps latest connection handle)
let waSocket = null;
let latestQr = null;
let connectionStatus = "init";

// socket.io basic broadcast
io.on("connection", (socket) => {
  logger.info("Client connected to socket.io");
  socket.emit("qr", latestQr);
  socket.emit("status", connectionStatus);
});

// Start or restart the WhatsApp connection
async function startWhatsApp() {
  try {
    ensureFolder("./src/session");
    const { state, saveCreds } = await useMultiFileAuthState("./src/session");
    // fetch version info (object)
    const { version, isLatest } = await fetchLatestBaileysVersion();
    logger.info({ version, isLatest }, "Baileys version info");

    waSocket = makeWASocket({
      logger,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      version,
      printQRInTerminal: false,
      browser: ["Mega-MD", "Chrome", "1.0.0"],
      // safe defaults for current releases
      syncFullHistory: false,
      markOnlineOnConnect: false,
    });

    // Save creds when updated
    waSocket.ev.on("creds.update", saveCreds);

    // connection updates
    waSocket.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        latestQr = qr;
        connectionStatus = "qr";
        io.emit("qr", qr);
        io.emit("status", connectionStatus);
        logger.info("QR emitted");
      }

      if (connection) {
        connectionStatus = connection;
        io.emit("status", connectionStatus);
        logger.info("connection.update", connection);
      }

      if (connection === "close") {
        const code = lastDisconnect?.error?.output?.statusCode || lastDisconnect?.error?.message;
        logger.warn("Connection closed:", code);
        io.emit("status", "close");
        // if logged out then clear saved creds
        if (code === DisconnectReason.loggedOut) {
          logger.warn("Logged out — clearing session folder");
          emptyFolder("./src/session");
        }
        // restart after small delay
        setTimeout(() => startWhatsApp().catch((e) => logger.error(e)), 2000);
      }

      if (connection === "open") {
        latestQr = null;
        io.emit("qr", null);
        connectionStatus = "open";
        io.emit("status", connectionStatus);
        logger.info("Connected to WhatsApp");
        // Save a copy of creds.json for user convenience
        try {
          if (state.creds) {
            const final = encodeBuffers(state.creds);
            const credsPath = path.resolve("./src/session/creds.json");
            fs.writeFileSync(credsPath, JSON.stringify(final, null, 2), "utf8");
            logger.info("Wrote creds.json");
          }
        } catch (err) {
          logger.error("Error writing creds copy:", err);
        }
      }
    });

    // messages handler
    waSocket.ev.on("messages.upsert", async (upsert) => {
      try {
        const messages = upsert.messages || [];
        for (const msg of messages) {
          if (!msg.message || msg.key.fromMe) continue;
          const jid = msg.key.remoteJid;
          const text = (msg.message.conversation) || (msg.message.extendedTextMessage?.text) || "";
          io.emit("msg.log", `${jid}: ${text}`);
          logger.info("Incoming message", { jid, text });
          // ping handler
          if (text?.trim() === "!ping") {
            await waSocket.sendMessage(jid, { text: "Pong from Mega-MD Web!" });
          }
        }
      } catch (err) {
        logger.error("messages.upsert error:", err);
      }
    });

    // pairing request listener (some versions support sock.requestPairingCode(phone))
    // we'll expose an endpoint that calls waSocket.requestPairingCode safely
    logger.info("startWhatsApp finished");
  } catch (err) {
    logger.error("startWhatsApp error:", err);
    // try again in a bit
    setTimeout(() => startWhatsApp().catch((e) => logger.error(e)), 3000);
  }
}

// endpoint: request pairing code for a phone number (phone must include country code)
app.post("/request-pairing", async (req, res) => {
  const phone = (req.body?.phone || "").toString().trim();
  if (!phone) return res.status(400).json({ ok: false, error: "phone required" });
  if (!waSocket) return res.status(500).json({ ok: false, error: "not connected" });

  try {
    // Some baileys versions provide requestPairingCode; others use a different API.
    if (typeof waSocket.requestPairingCode === "function") {
      const result = await waSocket.requestPairingCode(phone);
      // result typically contains { code, ref, ttl, ... }
      io.emit("pairing.code", result);
      return res.json({ ok: true, result });
    } else {
      // fallback: try to call an ephemeral 'requestPairingCode' via query (best effort)
      try {
        const result = await waSocket.requestPairingCode?.(phone);
        io.emit("pairing.code", result);
        return res.json({ ok: true, result });
      } catch (err) {
        logger.error("requestPairingCode not available or failed:", err);
        return res.status(500).json({ ok: false, error: "requestPairingCode not supported in this Baileys build", details: String(err) });
      }
    }
  } catch (err) {
    logger.error("request-pairing error:", err);
    return res.status(500).json({ ok: false, error: String(err) });
  }
});

// endpoint: generate session zip and send (session generator API)
app.get("/session-download", async (req, res) => {
  try {
    const sessionDir = path.resolve("./src/session");
    if (!fs.existsSync(sessionDir)) return res.status(404).send("No session folder found");

    // create zip stream on the fly
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", 'attachment; filename="Mega-MD-session.zip"');

    const archive = archiver("zip", { zlib: { level: 9 } });
    archive.on("error", (err) => {
      logger.error("Archive error:", err);
      res.status(500).end();
    });
    archive.pipe(res);
    archive.directory(sessionDir, false);
    await archive.finalize();
    // response stream ends after finalize
  } catch (err) {
    logger.error("session-download error:", err);
    res.status(500).json({ ok: false, error: String(err) });
  }
});

// clear session files (useful after logout)
app.post("/clear-session", async (req, res) => {
  try {
    const sessionDir = path.resolve("./src/session");
    if (!fs.existsSync(sessionDir)) return res.json({ ok: true, cleared: 0 });
    const files = fs.readdirSync(sessionDir);
    let removed = 0;
    for (const file of files) {
      const full = path.join(sessionDir, file);
      if (fs.lstatSync(full).isFile()) {
        fs.unlinkSync(full);
        removed++;
      }
    }
    return res.json({ ok: true, removed });
  } catch (err) {
    logger.error("clear-session error:", err);
    return res.status(500).json({ ok: false, error: String(err) });
  }
});

// start server and WhatsApp connection
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  logger.info(`Server listening on http://localhost:${PORT}`);
  startWhatsApp().catch((e) => logger.error("startWhatsApp initial error:", e));
});
