import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import cookieParser from "cookie-parser";
import express from "express";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { Server } from "socket.io";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import { errorMiddleware } from "../src/middlewares/error.middleware.js";
import { Community } from "../src/models/community.model.js";
import { CommunityGroup } from "../src/models/community-group.model.js";
import { CommunityMember } from "../src/models/community-member.model.js";
import { User } from "../src/models/user.model.js";
import { DirectConversation } from "../src/modules/experimental-chat/models/direct-conversation.model.js";
import { DirectMessage } from "../src/modules/experimental-chat/models/direct-message.model.js";
import { ChatAttachment } from "../src/modules/experimental-chat/models/attachment.model.js";
import { publishDirectChange } from "../src/modules/experimental-chat/direct-socket.js";
import { createExperimentalChatRouter } from "../src/modules/experimental-chat/routes.js";
import { registerExperimentalChatNamespace } from "../src/modules/experimental-chat/socket.js";
import { authRouter } from "../src/routes/auth.routes.js";
import { communityRouter } from "../src/routes/community.routes.js";
import { userRouter } from "../src/routes/user.routes.js";
import { createAccessToken, verifyAccessToken } from "../src/utils/tokens.js";
import { startBrowser, waitForBrowser } from "./helpers/experimental-browser.js";

type Browser = Awaited<ReturnType<typeof startBrowser>>;
type Page = Awaited<ReturnType<Browser["context"]>>;
const buildDir = fileURLToPath(new URL("../.test-tmp/phase10-browser-site/", import.meta.url));
const app = express();
const server = createServer(app);
const io = new Server(server);
const allowlist = new Set<string>();
const eligible = (id: string) => allowlist.has(id);
const namespace = registerExperimentalChatNamespace(io, { isEligible: eligible, checkIntervalMs: 1_000 });
const password = `Fixture-${randomBytes(12).toString("hex")}!`;
const students = [{ email: "browser-alice@college.edu", name: "Browser Alice" }, { email: "browser-bob@college.edu", name: "Browser Bob" },
  { email: "browser-outsider@college.edu", name: "Browser Outsider" }];
const groupName = "Java Lab Discussion";
const communityName = "Browser Java Lab";
const api = "/api/experimental-chat/v1";
const auth = (id: string) => `Bearer ${createAccessToken(id, "STUDENT")}`;

function visible(page: Page, phrase: string, scope = "body") {
  return page.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(scope)})?.innerText.includes(${JSON.stringify(phrase)}))`);
}

function see(page: Page, phrase: string, scope?: string) {
  return waitForBrowser(`see ${phrase}`, () => visible(page, phrase, scope));
}

async function click(page: Page, label: string, selector = "button", withinMessage?: string) {
  await waitForBrowser(`click ${label}`, () => page.evaluate<boolean>(`(() => {
    const root = ${withinMessage ? `Array.from(document.querySelectorAll('li[id^="experimental-message-"]')).find((item) => Array.from(item.querySelectorAll('p')).some((p) => p.textContent === ${JSON.stringify(withinMessage)}))` : "document"};
    const button = Array.from(root?.querySelectorAll(${JSON.stringify(selector)}) ?? []).find((item) =>
      item.getClientRects().length && !item.disabled && [item.textContent.trim(), item.getAttribute('aria-label'), item.title].includes(${JSON.stringify(label)}));
    button?.click();
    return Boolean(button);
  })()`));
}

async function fill(page: Page, selector: string, value: string) {
  await waitForBrowser(`fill ${selector}`, () => page.evaluate<boolean>(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    if (!input || input.disabled) return false;
    const prototype = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`));
}

async function logIn(page: Page, student: number) {
  await page.navigate("/login");
  try {
    await fill(page, 'input[type="email"]', students[student]!.email);
  } catch (error) {
    const state = await page.evaluate(`({ path: location.pathname, title: document.title, ready: document.readyState,
      status: performance.getEntriesByType('navigation')[0]?.responseStatus, contentType: document.contentType,
      appMounted: Boolean(document.getElementById('root')?.childElementCount), htmlFound: Boolean(document.getElementById('root')) })`);
    throw new Error(`Login form unavailable ${JSON.stringify(state)}`, { cause: error });
  }
  await fill(page, 'input[type="password"]', password);
  await click(page, "Sign In to Workspace");
  await waitForBrowser("finish login", () => page.evaluate<boolean>("location.pathname === '/dashboard'"));
  await page.navigate("/experimental/chat");
  await see(page, "Socket.IO: Connected");
}

async function send(page: Page, message: string) {
  await fill(page, "#direct-message-draft", message);
  await click(page, "Send");
}

async function chooseGroup(page: Page) {
  await click(page, "Communities");
  await click(page, communityName, '[aria-label="Your communities"] li button span:first-child');
  await click(page, groupName, "button");
  await see(page, "Group subscription: Connected");
}

async function removeProfile(profile: string) {
  const target = await realpath(profile);
  if (dirname(target) !== await realpath(tmpdir()) || !basename(target).startsWith("studyconnect-browser-")) {
    throw new Error("Browser profile escaped its temporary directory");
  }
  await rm(target, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
}

async function removeFixtures(directory: string) {
  const target = await realpath(directory);
  if (dirname(target) !== await realpath(tmpdir()) || !basename(target).startsWith("studyconnect-browser-fixtures-")) {
    throw new Error("Browser fixture directory escaped its temporary directory");
  }
  await rm(target, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
}

function pdfFixture() {
  const prefix = "%PDF-1.7\n";
  const catalog = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
  const pages = "2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n";
  return Buffer.from(prefix + catalog + pages + [
    "xref\n0 3\n0000000000 65535 f \n",
    String(prefix.length).padStart(10, "0") + " 00000 n \n",
    String(prefix.length + catalog.length).padStart(10, "0") + " 00000 n \n",
    "trailer\n<< /Size 3 /Root 1 0 R >>\nstartxref\n",
    String(prefix.length + catalog.length + pages.length) + "\n%%EOF\n"
  ].join(""));
}

function voiceFixture(seconds: number) {
  const samples = 16_000 * seconds;
  const data = Buffer.alloc(44 + samples * 2);
  data.write("RIFF", 0); data.writeUInt32LE(data.length - 8, 4); data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(16_000, 24); data.writeUInt32LE(32_000, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write("data", 36); data.writeUInt32LE(samples * 2, 40);
  return data;
}

describe.skipIf(process.env.EXPERIMENTAL_CHAT_BROWSER !== "true")("experimental chat in isolated Chromium contexts", () => {
  let mongo: MongoMemoryReplSet | undefined;
  let profile: string | undefined;
  let fixturesDir: string | undefined;
  let browser: Browser | undefined;
  let origin: string;
  let ids: string[];
  let communityId: string;
  let groupId: string;
  const contexts: Page[] = [];

  async function pages() {
    const pair = await Promise.all([browser!.context(), browser!.context()]);
    contexts.push(...pair);
    await logIn(pair[0], 0);
    await logIn(pair[1], 1);
    return pair;
  }

  async function openDirect(first: Page, second: Page) {
    await click(first, "Direct Messages");
    await fill(first, "#direct-peer-id", ids[1]!);
    await click(first, "Start conversation");
    await waitForBrowser("Alice's DM composer", () => first.evaluate<boolean>("Boolean(document.querySelector('#direct-message-draft'))"));
    await click(second, "Direct Messages");
    await click(second, students[0]!.name, '[aria-label="Direct conversations"] li button span span:first-child');
    await waitForBrowser("Bob's DM composer", () => second.evaluate<boolean>("Boolean(document.querySelector('#direct-message-draft'))"));
  }

  beforeAll(async () => {
    if (!existsSync(join(buildDir, "index.html"))) throw new Error("Run node web/scripts/build-experimental-e2e.mjs first");
    profile = await mkdtemp(join(tmpdir(), "studyconnect-browser-"));
    fixturesDir = await mkdtemp(join(tmpdir(), "studyconnect-browser-fixtures-"));
    await Promise.all([
      writeFile(join(fixturesDir, "Diagram.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQ0bD5DwACRAF4aig0hQAAAABJRU5ErkJggg==", "base64")),
      writeFile(join(fixturesDir, "Notes.pdf"), pdfFixture()),
      writeFile(join(fixturesDir, "Outline.txt"), Buffer.alloc(64 * 1024, 0x61)),
      writeFile(join(fixturesDir, "Retry notes.txt"), Buffer.alloc(256 * 1024, 0x61)),
      writeFile(join(fixturesDir, "Voice 61 seconds.wav"), voiceFixture(61))
    ]);
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    await connectDatabase(mongo.getUri());
    const users = await User.create(students.map((student, i) => ({ email: student.email, fullName: student.name, password,
      rollNumber: `BROWSER-${i}`, department: "Computer Science", academicYear: 2 })));
    ids = users.map((user) => user.id);
    ids.forEach((id) => allowlist.add(id));
    const community = await Community.create({ name: communityName, slug: "browser-java", category: "SUBJECT", visibility: "PRIVATE", owner: ids[0] });
    communityId = community.id;
    const group = await CommunityGroup.create({ communityId, name: groupName, createdBy: ids[0], streamChannelId: "browser-fixture-only" });
    groupId = group.id;
    await CommunityMember.create([{ communityId, userId: ids[0], role: "OWNER", status: "ACTIVE" },
      { communityId, userId: ids[1], role: "MEMBER", status: "ACTIVE" }]);
    app.use(express.json({ limit: "64kb" }), cookieParser());
    app.use("/api/auth", authRouter);
    app.use("/api/users", userRouter);
    app.use("/api/communities", communityRouter);
    app.use(api, createExperimentalChatRouter(eligible, (id, seq) => publishDirectChange(namespace, id, seq)));
    app.use("/api", (_req, res) => { res.sendStatus(404); });
    app.use((req, res, next) => {
      res.set("Content-Security-Policy", `connect-src 'self' ws://127.0.0.1:${req.socket.localPort}; form-action 'self'`);
      next();
    });
    app.use(express.static(buildDir));
    app.get(/.*/, (_req, res) => { res.sendFile("index.html", { root: buildDir }); });
    app.use(errorMiddleware);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    origin = `http://127.0.0.1:${port}`;
    await request(origin).get("/login").expect(200).expect(/<title>StudyConnect<\/title>/);
    browser = await startBrowser(profile, port);
  });

  afterEach(async () => { await Promise.all(contexts.splice(0).map((page) => page.dispose())); });
  afterAll(async () => {
    try { await browser?.close(); }
    finally {
      try { if (server.listening) await io.close(); }
      finally {
        await disconnectDatabase();
        await mongo?.stop();
        if (profile) await removeProfile(profile);
        if (fixturesDir) await removeFixtures(fixturesDir);
      }
    }
  });

  it("converges across two signed-in DM sessions after replies, edits, reactions, deletion, and disconnect", async () => {
    const [alice, bob] = await pages();
    await openDirect(alice, bob);
    await see(alice, "No messages yet.");
    await see(bob, "No messages yet.");
    const initial = "Synthetic direct message";
    const edited = "Edited after reconnect";
    const reply = "Synthetic quoted reply";
    await send(alice, initial);
    await see(bob, initial);
    await bob.foreground();
    await bob.evaluate(`document.querySelector('li[data-read-id]')?.scrollIntoView()`);
    await see(alice, "· Read");
    await click(bob, "Reply", "button", initial);
    await send(bob, reply);
    await see(alice, reply);
    await click(bob, "React", "button", initial);
    await click(bob, "👍", 'button', initial);
    await see(alice, "👍 1");
    const conversation = await DirectConversation.findOne({ type: "DIRECT", participantIds: ids[0] }).orFail().lean();
    await bob.network(true);
    for (const socket of namespace.sockets.values()) {
      const token = socket.handshake.auth.token;
      if (typeof token === "string" && verifyAccessToken(token).sub === ids[1]) socket.conn.close();
    }
    await see(bob, "Socket.IO: Disconnected");
    await click(alice, "Edit", "button", initial);
    await fill(alice, '[aria-label="Edit message text"]', edited);
    await click(alice, "Save edit", "button", initial);
    await see(alice, edited);
    await bob.network(false, 100);
    await see(bob, "Socket.IO: Connected");
    await see(bob, edited);
    expect(await visible(bob, "· Edited")).toBe(true);
    for (const sequence of [3, 2, 3]) namespace.to(`exp-chat:direct:${conversation._id}`).emit("conversation:changed", {
      conversationId: String(conversation._id), sequence
    });
    await click(alice, "Delete", "button", edited);
    await click(alice, "Confirm delete", "button", edited);
    await see(alice, "This message was deleted.");
    await see(bob, "This message was deleted.");
    await bob.navigate("/experimental/chat");
    await see(bob, "Socket.IO: Connected");
    await click(bob, "Direct Messages");
    await click(bob, students[0]!.name, '[aria-label="Direct conversations"] li button span span:first-child');
    await see(bob, "This message was deleted.");
    expect(await visible(bob, edited, '[aria-label="Messages"]')).toBe(false);
    expect(await bob.evaluate<number>(`document.querySelectorAll('[aria-label="Messages"] > li').length`)).toBe(2);
    expect(await DirectMessage.countDocuments({ conversationId: conversation._id })).toBe(2);
  }, 110_000);

  it("uses current group policy and enforces muted and removed membership in both browser and API", async () => {
    const [alice, bob] = await pages();
    await Promise.all([chooseGroup(alice), chooseGroup(bob)]);
    await send(alice, "Can you explain Java collectors?");
    await see(bob, "Can you explain Java collectors?");
    await send(bob, "Java streams use collectors for reductions.");
    await see(alice, "Java streams use collectors for reductions.");
    await click(bob, "Thread", "button", "Can you explain Java collectors?");
    await see(bob, "No thread replies yet.");
    await send(bob, "How does groupingBy handle keys?");
    await click(alice, "Thread (1)", "button", "Can you explain Java collectors?");
    await see(alice, "How does groupingBy handle keys?", '[aria-label="Thread replies"]');
    await click(alice, "Close thread");
    const settings = `/api/communities/${communityId}/academic-moderation-settings`;
    await request(origin).patch(settings).set("Authorization", auth(ids[0]!))
      .send({ enabled: true, subject: "Java Programming", permittedTopics: ["Java", "Collections"] }).expect(200);
    await send(alice, "How does Java type erasure work?");
    await see(bob, "How does Java type erasure work?");
    const blocked = "Let's watch a movie!";
    await send(alice, blocked);
    await see(alice, "This message appears off-topic");
    expect(await alice.evaluate<string>("document.querySelector('#direct-message-draft').value")).toBe(blocked);
    expect(await visible(bob, blocked, '[aria-label="Messages"]')).toBe(false);
    const conversation = await DirectConversation.findOne({ type: "GROUP", groupId }).orFail().lean();
    expect(await DirectMessage.exists({ conversationId: conversation._id, text: blocked })).toBeNull();
    await send(alice, "Why?");
    await see(bob, "Why?");
    await CommunityMember.updateOne({ communityId, userId: ids[1] }, { status: "MUTED" });
    await see(bob, "your membership is read-only");
    expect(await bob.evaluate<boolean>("Boolean(document.querySelector('#direct-message-draft'))")).toBe(false);
    await CommunityMember.updateOne({ communityId, userId: ids[1] }, { status: "LEFT" });
    await waitForBrowser("revoked history disappears", async () => !(await visible(bob, "How does Java type erasure work?")));
    await request(origin).get(`${api}/conversations/${conversation._id}/messages`).set("Authorization", auth(ids[1]!)).expect(403);
    await alice.navigate("/dashboard");
    await click(alice, "Sign Out");
    await waitForBrowser("finish logout", () => alice.evaluate<boolean>("location.pathname === '/login'"));
    await logIn(alice, 1);
    await click(alice, "Communities");
    await see(alice, "No accessible communities.");
    expect(await visible(alice, "How does Java type erasure work?")).toBe(false);
  }, 110_000);

  it("records, persists, and plays a voice note through private attachment access with a synthetic microphone", async () => {
    const [alice, bob] = await pages();
    await openDirect(alice, bob);
    await alice.foreground();
    await click(alice, "Record voice note");
    await see(alice, "Stop recording");
    // Collect more than one media buffer before finalizing the recording.
    await new Promise((resolve) => setTimeout(resolve, 1_150));
    await click(alice, "Stop recording");
    await waitForBrowser("recorded preview", () => alice.evaluate<boolean>(`Boolean(document.querySelector('[aria-label="Voice note preview"]'))`));
    await click(alice, "Attach voice note");
    await click(alice, "Send");
    await bob.foreground();
    await click(bob, "Load voice note");
    await waitForBrowser("remote voice metadata", () => bob.evaluate<boolean>(`(() => {
      const audio = document.querySelector('[aria-label="Messages"] audio');
      return Boolean(audio && audio.readyState >= 2 && audio.duration > 0);
    })()`));
    await bob.evaluate(`void document.querySelector('[aria-label="Messages"] audio').play().catch(() => {})`);
    await waitForBrowser("received audio advances", () => bob.evaluate<boolean>(`document.querySelector('[aria-label="Messages"] audio').currentTime > 0`));
    await bob.evaluate(`document.querySelector('[aria-label="Messages"] audio').pause()`);
    const conversation = await DirectConversation.findOne({ type: "DIRECT", participantIds: ids[0] }).orFail().lean();
    const stored = await DirectMessage.findOne({ conversationId: conversation._id, "attachments.category": "voice" }).orFail().lean();
    expect(stored.attachments?.[0]).toMatchObject({ mime: "audio/wav", durationMs: expect.any(Number) });
  }, 60_000);

  it("selects real browser file inputs, stages and recovers private image and document attachments", async () => {
    const [alice, bob] = await pages();
    await openDirect(alice, bob);
    const files = [join(fixturesDir!, "Diagram.png"), join(fixturesDir!, "Notes.pdf"), join(fixturesDir!, "Outline.txt")];
    await alice.network(false, 0, 32 * 1024);
    await alice.setInputFiles('input[aria-label="Attach images"]', [files[0]!]);
    await alice.setInputFiles('input[aria-label="Attach documents"]', files.slice(1));
    await see(alice, "Diagram.png", '[aria-label="Draft attachments"]');
    await see(alice, "Notes.pdf", '[aria-label="Draft attachments"]');
    await see(alice, "Outline.txt", '[aria-label="Draft attachments"]');
    await waitForBrowser("selected image local preview", () => alice.evaluate<boolean>(`Boolean(document.querySelector('[aria-label="Draft attachments"] img[alt="Preview of Diagram.png"]'))`));
    await see(alice, "Uploading", '[aria-label="Draft attachments"]');
    await see(alice, "Ready to send", '[aria-label="Draft attachments"]');
    await alice.network(false);
    expect(await alice.evaluate<number>(`document.querySelectorAll('[aria-label="Draft attachments"] > li').length`)).toBe(3);
    expect(await visible(alice, "Diagram.png", '[aria-label="Messages"]')).toBe(false);

    const conversation = await DirectConversation.findOne({ type: "DIRECT", participantIds: ids[0] }).orFail().lean();
    await bob.network(true);
    await send(alice, "Synthetic image and document bundle");
    await bob.network(false, 100);
    await see(bob, "Socket.IO: Connected");
    await see(bob, "Synthetic image and document bundle", '[aria-label="Messages"]');
    for (const name of ["Diagram.png", "Notes.pdf", "Outline.txt"]) await see(bob, name, '[aria-label="Messages"]');

    const message = await DirectMessage.findOne({ conversationId: conversation._id, text: "Synthetic image and document bundle" }).orFail().lean();
    expect(message.attachments).toHaveLength(3);
    const rows = await ChatAttachment.find({ messageId: message._id }).lean();
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.status === "ATTACHED" && row.scanStatus === "SKIPPED")).toBe(true);

    await click(bob, "Open image Diagram.png");
    await waitForBrowser("authorized image viewer", () => bob.evaluate<boolean>(`Boolean(document.querySelector('dialog[open] img[alt="Diagram.png"]'))`));
    await click(bob, "Close image");

    const pdf = rows.find((row) => row.fileName === "Notes.pdf");
    expect(pdf).toBeDefined();
    const downloadPath = `${api}/conversations/${conversation._id}/attachments/${pdf!._id}/download`;
    const downloaded = await request(origin).get(downloadPath).set("Authorization", auth(ids[1]!)).buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        response.on("end", () => callback(null, Buffer.concat(chunks)));
      });
    expect(downloaded.status).toBe(200);
    expect(downloaded.body).toEqual(await import("node:fs/promises").then(({ readFile }) => readFile(files[1]!)));
    expect(pdf!.digest).toBe(createHash("sha256").update(downloaded.body).digest("hex"));
    const text = rows.find((row) => row.fileName === "Outline.txt");
    expect(text).toBeDefined();
    const textDownload = await request(origin).get(`${api}/conversations/${conversation._id}/attachments/${text!._id}/download`)
      .set("Authorization", auth(ids[1]!)).buffer(true).parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        response.on("end", () => callback(null, Buffer.concat(chunks)));
      });
    expect(textDownload.status).toBe(200);
    expect(textDownload.body).toEqual(await import("node:fs/promises").then(({ readFile }) => readFile(files[2]!)));
    await request(origin).get(downloadPath).set("Authorization", auth(ids[2]!)).expect(403);

    await bob.navigate("/experimental/chat");
    await see(bob, "Socket.IO: Connected");
    await click(bob, "Direct Messages");
    await click(bob, students[0]!.name, '[aria-label="Direct conversations"] li button span span:first-child');
    await see(bob, "Synthetic image and document bundle", '[aria-label="Messages"]');
    await click(bob, "Open image Diagram.png");
    await waitForBrowser("recovered image remains accessible", () => bob.evaluate<boolean>(`Boolean(document.querySelector('dialog[open] img[alt="Diagram.png"]'))`));

    await bob.navigate("/dashboard");
    await click(bob, "Sign Out");
    await waitForBrowser("recipient logout", () => bob.evaluate<boolean>("location.pathname === '/login'"));
    await logIn(bob, 2);
    expect(await visible(bob, "Synthetic image and document bundle", '[aria-label="Messages"]')).toBe(false);
    await request(origin).get(downloadPath).set("Authorization", auth(ids[2]!)).expect(403);
  }, 90_000);

  it("cancels an in-flight browser attachment upload and retries once with a fresh upload key", async () => {
    const [alice, bob] = await pages();
    await openDirect(alice, bob);
    await alice.network(false, 0, 16 * 1024);
    await alice.setInputFiles('input[aria-label="Attach documents"]', [join(fixturesDir!, "Retry notes.txt")]);
    await see(alice, "Uploading", '[aria-label="Draft attachments"]');
    await click(alice, "Cancel upload");
    const conversation = await DirectConversation.findOne({ type: "DIRECT", participantIds: ids[0] }).orFail().lean();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await ChatAttachment.countDocuments({ conversationId: conversation._id, uploaderId: ids[0], fileName: "Retry notes.txt",
      status: { $in: ["READY", "ATTACHED"] } })).toBe(0);
    await alice.network(false);
    await click(alice, "Retry upload");
    await see(alice, "Ready to send", '[aria-label="Draft attachments"]');
    await send(alice, "Retry attachment exactly once");
    await see(bob, "Retry attachment exactly once", '[aria-label="Messages"]');
    const saved = await DirectMessage.find({ conversationId: conversation._id, text: "Retry attachment exactly once" }).lean();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.attachments).toHaveLength(1);
    expect(await ChatAttachment.countDocuments({ messageId: saved[0]!._id, status: "ATTACHED" })).toBe(1);
  }, 90_000);

  it("auto-stops at the 60-second voice timer boundary and releases synthetic microphone tracks", async () => {
    const [alice, bob] = await pages();
    await openDirect(alice, bob);
    await alice.evaluate(`(() => {
      const cap = { requestedMs: 0, startedAt: 0, fired: false };
      window.__voiceCap = cap;
      const nativeTimeout = window.setTimeout.bind(window);
      window.setTimeout = (handler, delay, ...args) => {
        if (delay === 60_000 && typeof handler === 'function') {
          cap.requestedMs = delay;
          cap.startedAt = performance.now();
          return nativeTimeout(() => { cap.fired = true; handler(...args); }, 3_000);
        }
        return nativeTimeout(handler, delay, ...args);
      };
      const nativeGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (...args) => {
        const stream = await nativeGetUserMedia(...args);
        window.__syntheticStream = stream;
        return stream;
      };
      const nativeStop = MediaStreamTrack.prototype.stop;
      MediaStreamTrack.prototype.stop = function() {
        sessionStorage.setItem('__chatTrackStopped', 'yes');
        return nativeStop.call(this);
      };
      sessionStorage.removeItem('__chatTrackStopped');
    })()`);
    await click(alice, "Record voice note");
    await see(alice, "Recording · up to 60 seconds");
    await waitForBrowser("recording remains active just before accelerated cap", async () => alice.evaluate<boolean>(`{
      const cap = window.__voiceCap;
      cap.requestedMs === 60_000 && performance.now() - cap.startedAt >= 2_500 && !cap.fired
        && Boolean(document.querySelector('button') && Array.from(document.querySelectorAll('button')).some((b) => b.textContent.trim() === 'Stop recording'))
    }`), 8_000);
    await waitForBrowser("60-second cap callback prepares preview", async () => alice.evaluate<boolean>(`Boolean(window.__voiceCap.fired && document.querySelector('[aria-label="Voice note preview"]'))`), 12_000);
    await waitForBrowser("capped WAV preview metadata", async () => alice.evaluate<boolean>(`(() => {
      const audio = document.querySelector('[aria-label="Voice note preview"]');
      return Boolean(audio && Number.isFinite(audio.duration) && audio.duration > 0);
    })()`), 12_000);
    const capture = await alice.evaluate<{ requestedMs: number; fired: boolean; tracksEnded: boolean; duration: number }>(`(() => {
      const audio = document.querySelector('[aria-label="Voice note preview"]');
      return { requestedMs: window.__voiceCap.requestedMs, fired: window.__voiceCap.fired,
        tracksEnded: window.__syntheticStream.getTracks().every((track) => track.readyState === 'ended'), duration: audio?.duration ?? 0 };
    })()`);
    expect(capture).toMatchObject({ requestedMs: 60_000, fired: true, tracksEnded: true });
    expect(capture.duration).toBeGreaterThan(0);
    await click(alice, "Attach voice note");
    await see(alice, "Ready to send", '[aria-label="Draft attachments"]');
    await send(alice, "Voice note stopped by the configured cap");
    await see(bob, "Voice note stopped by the configured cap", '[aria-label="Messages"]');
    const conversation = await DirectConversation.findOne({ type: "DIRECT", participantIds: ids[0] }).orFail().lean();
    const saved = await DirectMessage.findOne({ conversationId: conversation._id, text: "Voice note stopped by the configured cap" }).orFail().lean();
    expect(saved.attachments?.[0]).toMatchObject({ mime: "audio/wav", durationMs: expect.any(Number) });
    expect(saved.attachments?.[0]?.durationMs).toBeLessThanOrEqual(60_000);
    const row = await ChatAttachment.findById(saved.attachments?.[0]?._id).orFail().lean();
    const tooLong = await request(origin).put(`${api}/conversations/${conversation._id}/attachments/${crypto.randomUUID()}`)
      .set("Authorization", auth(ids[0]!)).attach("file", join(fixturesDir!, "Voice 61 seconds.wav"), { contentType: "audio/wav" });
    expect(tooLong.status).toBe(415);
    await click(bob, `Load voice note ${row.fileName}`);
    await waitForBrowser("recipient receives capped voice note", () => bob.evaluate<boolean>(`(() => {
      const audio = document.querySelector('[aria-label="Messages"] audio');
      return Boolean(audio && audio.readyState >= 2 && audio.duration > 0 && audio.duration <= 60);
    })()`));
    await bob.evaluate(`void document.querySelector('[aria-label="Messages"] audio').play().catch(() => {})`);
    await waitForBrowser("recipient voice playback advances", () => bob.evaluate<boolean>(`document.querySelector('[aria-label="Messages"] audio').currentTime > 0`));
    await bob.evaluate(`document.querySelector('[aria-label="Messages"] audio').pause()`);
    const baselineMessageCount = await DirectMessage.countDocuments({ conversationId: conversation._id });

    await click(alice, "Record voice note");
    await see(alice, "Stop recording");
    await click(alice, "Cancel recording");
    expect(await alice.evaluate<boolean>(`window.__syntheticStream.getTracks().every((track) => track.readyState === 'ended')`)).toBe(true);
    expect(await alice.evaluate<boolean>(`!document.querySelector('[aria-label="Voice note preview"]')`)).toBe(true);
    expect(await DirectMessage.countDocuments({ conversationId: conversation._id })).toBe(baselineMessageCount);

    await request(origin).post(`${api}/conversations/direct`).set("Authorization", auth(ids[0]!)).send({ peerUserId: ids[2]! }).expect(200);
    await alice.navigate("/experimental/chat");
    await see(alice, "Socket.IO: Connected");
    await click(alice, "Direct Messages");
    await click(alice, students[1]!.name, '[aria-label="Direct conversations"] li button span span:first-child');
    await waitForBrowser("return to Bob conversation", () => alice.evaluate<boolean>("Boolean(document.querySelector('#direct-message-draft'))"));
    await alice.evaluate(`(() => {
      const nativeGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (...args) => {
        const stream = await nativeGetUserMedia(...args);
        window.__syntheticStream = stream;
        return stream;
      };
      const nativeStop = MediaStreamTrack.prototype.stop;
      MediaStreamTrack.prototype.stop = function() {
        sessionStorage.setItem('__chatTrackStopped', 'yes');
        return nativeStop.call(this);
      };
    })()`);
    await alice.evaluate("sessionStorage.removeItem('__chatTrackStopped')");
    await click(alice, "Record voice note");
    await see(alice, "Stop recording");
    await click(alice, students[2]!.name, '[aria-label="Direct conversations"] li button span span:first-child');
    expect(await alice.evaluate<string | null>("sessionStorage.getItem('__chatTrackStopped')")).toBe("yes");
    expect(await alice.evaluate<boolean>(`window.__syntheticStream.getTracks().every((track) => track.readyState === 'ended')`)).toBe(true);
    expect(await DirectMessage.countDocuments({ conversationId: conversation._id })).toBe(baselineMessageCount);
    await alice.evaluate("sessionStorage.removeItem('__chatTrackStopped')");
    await click(alice, "Record voice note");
    await see(alice, "Stop recording");
    await alice.navigate("/dashboard");
    expect(await alice.evaluate<string | null>("sessionStorage.getItem('__chatTrackStopped')")).toBe("yes");
    expect(await DirectMessage.countDocuments({ conversationId: conversation._id })).toBe(baselineMessageCount);
    await click(alice, "Sign Out");
    await waitForBrowser("voice recorder account logout", () => alice.evaluate<boolean>("location.pathname === '/login'"));
    await logIn(alice, 2);
    await click(alice, "Direct Messages");
    expect(await visible(alice, "Voice note stopped by the configured cap", '[aria-label="Messages"]')).toBe(false);
  }, 90_000);

  it("keeps the direct workspace controls within portrait and landscape narrow viewports", async () => {
    const [alice] = await pages();
    await alice.setViewport(390, 844);
    await click(alice, "Direct Messages");
    await fill(alice, "#direct-peer-id", ids[1]!);
    await click(alice, "Start conversation");
    await waitForBrowser("narrow viewport composer", () => alice.evaluate<boolean>("Boolean(document.querySelector('#direct-message-draft'))"));

    const portrait = await alice.evaluate<{ width: number; scrollWidth: number; composerRight: number; sendVisible: boolean }>(`(() => {
      const composer = document.querySelector('#direct-message-draft').getBoundingClientRect();
      const send = Array.from(document.querySelectorAll('button')).find((button) => button.textContent.trim() === 'Send');
      const sendRect = send?.getBoundingClientRect();
      return { width: innerWidth, scrollWidth: document.documentElement.scrollWidth, composerRight: composer.right,
        sendVisible: Boolean(sendRect && sendRect.width > 0 && sendRect.left >= 0 && sendRect.right <= innerWidth) };
    })()`);
    expect(portrait.scrollWidth).toBeLessThanOrEqual(portrait.width);
    expect(portrait.composerRight).toBeLessThanOrEqual(portrait.width);
    expect(portrait.sendVisible).toBe(true);

    await alice.setViewport(844, 390);
    const landscape = await alice.evaluate<{ width: number; scrollWidth: number; composerRight: number; sendVisible: boolean }>(`(() => {
      const composer = document.querySelector('#direct-message-draft').getBoundingClientRect();
      const send = Array.from(document.querySelectorAll('button')).find((button) => button.textContent.trim() === 'Send');
      const sendRect = send?.getBoundingClientRect();
      return { width: innerWidth, scrollWidth: document.documentElement.scrollWidth, composerRight: composer.right,
        sendVisible: Boolean(sendRect && sendRect.width > 0 && sendRect.left >= 0 && sendRect.right <= innerWidth) };
    })()`);
    expect(landscape.scrollWidth).toBeLessThanOrEqual(landscape.width);
    expect(landscape.composerRight).toBeLessThanOrEqual(landscape.width);
    expect(landscape.sendVisible).toBe(true);
  }, 60_000);

  it("discovers students and reopens canonical DMs in the professional chat on mobile", async () => {
    const [alice] = await pages();
    await alice.navigate("/experimental/chat/new");
    await alice.setViewport(390, 844);
    await click(alice, "New Message");
    const search = '.chat-student-picker input[type="search"]';
    expect(await alice.evaluate<boolean>(`document.activeElement.matches('${search}')`)).toBe(true);
    await alice.escape();
    await waitForBrowser("New Message focus restored", () => alice.evaluate<boolean>("document.activeElement.textContent.trim() === 'New Message'"));
    const selectBob = async () => {
      await click(alice, "New Message");
      await fill(alice, search, students[1]!.name);
      await click(alice, students[1]!.name, ".chat-student-result .chat-list-copy span:first-child");
      await waitForBrowser("discovered conversation composer", () => alice.evaluate<boolean>("Boolean(document.querySelector('#direct-message-draft'))"));
    };
    await selectBob();
    const pairKey = [ids[0]!, ids[1]!].sort().join(":");
    const first = await DirectConversation.findOne({ type: "DIRECT", pairKey }).orFail().lean();
    const text = "Found this discussion through student search.";
    await send(alice, text);
    await see(alice, text, '[aria-label="Messages"]');
    await click(alice, "Back to chats");
    await fill(alice, 'input[aria-label="Search chats"]', "no matches here");
    await see(alice, "No matching chats");
    await selectBob();
    expect(await DirectConversation.countDocuments({ type: "DIRECT", pairKey })).toBe(1);
    expect(await DirectMessage.countDocuments({ conversationId: first._id, text })).toBe(1);
  }, 60_000);

  it("browses professional community groups, handles policy feedback and removes revoked content", async () => {
    const [alice, bob] = await pages();
    const longName = "Advanced Java Systems and Concurrent Programming";
    const group = await CommunityGroup.create({ communityId, name: longName, description: "Study Java collections together.",
      createdBy: ids[0], streamChannelId: "browser-phase-three-group" });
    await CommunityGroup.create({ communityId, name: "Archived browser discussion", createdBy: ids[0],
      streamChannelId: "browser-phase-three-archived", status: "ARCHIVED" });
    await CommunityMember.updateOne({ communityId, userId: ids[1] }, { status: "ACTIVE" });
    await request(origin).patch(`/api/communities/${communityId}/academic-moderation-settings`).set("Authorization", auth(ids[0]!))
      .send({ enabled: true, subject: "Java Programming", permittedTopics: ["Java", "Collections"] }).expect(200);

    const openCommunity = async (page: Page) => {
      await page.navigate("/experimental/chat/new");
      await click(page, "Communities");
      await fill(page, 'input[aria-label="Search communities"]', "not a community");
      await see(page, "No matching communities");
      await fill(page, 'input[aria-label="Search communities"]', "Java");
      await click(page, communityName, '[aria-label="Your communities"] .chat-directory-name');
      await fill(page, 'input[aria-label="Search groups"]', "archived");
      await see(page, "No matching groups");
      await fill(page, 'input[aria-label="Search groups"]', "advanced");
      await click(page, longName, '[aria-label="Discussion groups"] .chat-directory-name');
    };
    await bob.setViewport(390, 844);
    await Promise.all([openCommunity(alice), openCommunity(bob)]);
    const message = "How do Java collections preserve iteration order?";
    await send(alice, message);
    await see(bob, message, '[aria-label="Messages"]');
    await click(alice, "Conversation details", ".chat-details-wide");
    await see(alice, "Owner", ".chat-details");
    await see(alice, "Study Java collections together.", ".chat-details");
    if (process.env.EXPERIMENTAL_CHAT_GROUP_CAPTURE === "true") {
      await writeFile(join(dirname(buildDir.replace(/[\\/]$/, "")), "studyconnect-group-desktop.png"), await alice.screenshot());
    }

    await bob.setViewport(900, 680);
    await click(bob, "Conversation details", ".chat-details-narrow");
    await see(bob, "Member", ".chat-details-dialog");
    await bob.escape();
    await waitForBrowser("group details closed with focus restored", () =>
      bob.evaluate<boolean>("!document.querySelector('.chat-details-dialog').open && document.activeElement.classList.contains('chat-details-narrow')"));
    await click(bob, "Back to communities");
    await see(bob, message, '[aria-label="Messages"]');
    await bob.setViewport(390, 600);
    expect(await bob.evaluate<boolean>(`(() => {
      const composer = document.querySelector('#direct-message-draft').getBoundingClientRect();
      return composer.bottom <= innerHeight && document.documentElement.scrollWidth <= innerWidth;
    })()`)).toBe(true);
    await click(bob, "Thread", "button", message);
    await see(bob, "No thread replies yet.", '[aria-label="Message thread"]');
    await click(bob, "Close thread");
    await click(bob, "Back to groups");
    await see(bob, longName, '[aria-label="Discussion groups"]');
    await click(bob, "Back to communities");
    await click(bob, communityName, '[aria-label="Your communities"] .chat-directory-name');
    await click(bob, longName, '[aria-label="Discussion groups"] .chat-directory-name');
    await see(bob, message, '[aria-label="Messages"]');
    await bob.setViewport(390, 844);
    if (process.env.EXPERIMENTAL_CHAT_GROUP_CAPTURE === "true") {
      await writeFile(join(dirname(buildDir.replace(/[\\/]$/, "")), "studyconnect-group-mobile.png"), await bob.screenshot());
    }
    const blocked = "Let's watch a movie!";
    await send(bob, blocked);
    await see(bob, "This message appears off-topic");
    expect(await bob.evaluate<string>("document.querySelector('#direct-message-draft').value")).toBe(blocked);
    const conversation = await DirectConversation.findOne({ type: "GROUP", groupId: group.id }).orFail().lean();
    expect(await DirectMessage.exists({ conversationId: conversation._id, text: blocked })).toBeNull();
    await CommunityMember.updateOne({ communityId, userId: ids[1] }, { status: "MUTED" });
    await see(bob, "your membership is read-only");
    await CommunityMember.updateOne({ communityId, userId: ids[1] }, { status: "LEFT" });
    await waitForBrowser("professional group history removed", async () => !(await visible(bob, message)));
    await request(origin).get(`${api}/conversations/${conversation._id}/messages`).set("Authorization", auth(ids[1]!)).expect(403);
  }, 110_000);

  it("opens the professional chat layout across desktop, tablet and mobile viewports", async () => {
    const [alice, bob] = await pages();
    const created = await request(origin).post(`${api}/conversations/direct`).set("Authorization", auth(ids[0]!))
      .send({ peerUserId: ids[1]! }).expect(200);
    const conversationId = created.body.data.id as string;
    await Promise.all([alice.navigate("/experimental/chat/new"), bob.navigate("/experimental/chat/new")]);
    const row = '[aria-label="Direct conversations"] li button span span:first-child';
    await see(alice, students[1]!.name, '[aria-label="Direct conversations"]');
    await alice.evaluate("document.querySelector('[aria-label=\"Direct conversations\"] li button').focus()");
    await click(alice, students[1]!.name, row);
    await click(bob, students[0]!.name, row);
    const message = "I’ve added the reading notes for our next study session.";
    await send(alice, message);
    await see(bob, message, '[aria-label="Messages"]');
    await send(bob, "Thanks! I’ll bring two examples for the discussion.");
    await see(alice, "Thanks! I’ll bring two examples for the discussion.", '[aria-label="Messages"]');
    const response = "Thanks! I’ll bring two examples for the discussion.";
    await see(alice, "Today", ".chat-message-day");
    expect(await alice.evaluate<boolean>(`[...document.querySelectorAll('.chat-message-row')].some(row =>
      row.dataset.own && row.querySelector('p')?.textContent === ${JSON.stringify(message)})`)).toBe(true);
    await click(alice, "Message actions", "button", response);
    await click(alice, "Reply", "button", response);
    await see(alice, response, ".chat-composer-reply");
    await click(alice, "Cancel reply");
    expect(await alice.evaluate<boolean>("!document.querySelector('.chat-composer-reply') && document.activeElement.id === 'direct-message-draft'")).toBe(true);
    await click(alice, "Message actions", "button", response);
    await click(alice, "Reply", "button", response);
    await send(alice, "Let's compare them after class.");
    await see(bob, "Let's compare them after class.", '[aria-label="Messages"]');
    await waitForBrowser("open the loaded quote", () => alice.evaluate<boolean>(`(() => {
      const quote = [...document.querySelectorAll('.chat-message-quote')].find(button => button.textContent.includes(${JSON.stringify(response)}));
      quote?.click();
      return Boolean(quote);
    })()`));
    expect(await alice.evaluate<boolean>(`document.activeElement.innerText.includes(${JSON.stringify(response)})`)).toBe(true);
    await click(alice, "Message actions", "button", message);
    await click(alice, "Edit", "button", message);
    await fill(alice, '[aria-label="Edit message text"]', "An edit that will be canceled.");
    await alice.escape();
    expect(await alice.evaluate<boolean>("!document.querySelector('[aria-label=\"Edit message text\"]') && document.activeElement.getAttribute('aria-label') === 'Message actions'")).toBe(true);
    await click(bob, "Message actions", "button", message);
    await click(bob, "React", "button", message);
    await click(bob, "Thumbs up", "button", message);
    const reaction = "👍 1";
    await see(alice, reaction, '[aria-label="Messages"]');
    await waitForBrowser("the recipient's reaction is selected", () => bob.evaluate<boolean>(`[...document.querySelectorAll(
      '[aria-label="Messages"] button[aria-pressed="true"]')].some(button => button.textContent.trim() === ${JSON.stringify(reaction)})`));
    await click(alice, "Message actions", "button", "Let's compare them after class.");
    await click(alice, "Delete", "button", "Let's compare them after class.");
    await click(alice, "Confirm delete");
    await waitForBrowser("the professional reply is replaced by a tombstone", async () =>
      await visible(bob, "This message was deleted.", '[aria-label="Messages"]')
      && !(await visible(bob, "Let's compare them after class.", '[aria-label="Messages"]')));
    await click(alice, "Conversation details");
    await alice.evaluate("document.querySelector('.chat-details-wide').focus()");
    await see(alice, "Posting", ".chat-details");
    expect(await alice.evaluate<boolean>("document.querySelector('.chat-details').getBoundingClientRect().width > 0")).toBe(true);
    expect(await alice.evaluate<boolean>("document.querySelector('.chat-details-narrow').getClientRects().length === 0")).toBe(true);
    const capture = process.env.EXPERIMENTAL_CHAT_UI_CAPTURE === "true";
    await alice.evaluate("document.querySelector('.chat-timeline').scrollTop = document.querySelector('.chat-timeline').scrollHeight");
    if (capture) await writeFile(join(dirname(buildDir.replace(/[\\/]$/, "")), "studyconnect-phase4-chat-desktop.png"), await alice.screenshot());
    await alice.escape();
    expect(await alice.evaluate<boolean>("document.activeElement.classList.contains('chat-details-wide')")).toBe(true);

    await alice.setViewport(900, 720);
    await click(alice, "Conversation details", ".chat-details-narrow");
    expect(await alice.evaluate<boolean>("document.querySelector('.chat-details-dialog').matches(':modal')")).toBe(true);
    await alice.escape();
    await waitForBrowser("dialog closes with Escape and restores focus", () =>
      alice.evaluate<boolean>("!document.querySelector('.chat-details-dialog').open && document.activeElement.classList.contains('chat-details-narrow')"));
    for (const [width, height] of [[390, 844], [720, 390]] as const) {
      await alice.setViewport(width, height);
      expect(await alice.evaluate<boolean>(`(() => {
        const send = document.querySelector('.chat-composer button[type=submit]').getBoundingClientRect();
        return !document.querySelector('.chat-sidebar').getClientRects().length &&
          document.documentElement.scrollWidth <= innerWidth && send.right <= innerWidth && send.bottom <= innerHeight;
      })()`)).toBe(true);
    }
    await alice.setViewport(390, 844);
    if (capture) await writeFile(join(dirname(buildDir.replace(/[\\/]$/, "")), "studyconnect-phase4-chat-mobile.png"), await alice.screenshot());
    await click(alice, "Thread", "button", message);
    await see(alice, "Close thread", '[aria-label="Message thread"]');
    expect(await alice.evaluate<boolean>("document.querySelector('.chat-timeline').getClientRects().length === 0")).toBe(true);
    await see(alice, message, '[aria-label="Thread parent"]');
    await fill(alice, "#direct-message-draft", "Unsent thread draft");
    if (capture) await writeFile(join(dirname(buildDir.replace(/[\\/]$/, "")), "studyconnect-phase4-thread-mobile.png"), await alice.screenshot());
    await click(alice, "Close thread");
    expect(await alice.evaluate<string>("document.querySelector('#direct-message-draft').value")).toBe("");
    await fill(alice, "#direct-message-draft", "Unsent timeline draft");
    await click(alice, "Thread", "button", message);
    await waitForBrowser("thread draft restored", () =>
      alice.evaluate<boolean>("document.querySelector('#direct-message-draft').value === 'Unsent thread draft'"));
    await click(alice, "Close thread");
    expect(await alice.evaluate<string>("document.querySelector('#direct-message-draft').value")).toBe("Unsent timeline draft");
    await click(alice, "Back to chats");
    expect(await alice.evaluate<boolean>("!document.querySelector('#direct-message-draft')")).toBe(true);
    expect(await alice.evaluate<boolean>("document.activeElement.closest('[aria-label=\"Direct conversations\"]') !== null")).toBe(true);
    await click(alice, "Communities");
    await click(alice, communityName, '[aria-label="Your communities"] .chat-directory-name');
    await click(alice, groupName, '[aria-label="Discussion groups"] .chat-directory-name');
    await see(alice, groupName, ".chat-conversation-header");
    await click(alice, "Conversation details");
    await see(alice, "Membership", ".chat-details-dialog");
    await alice.escape();
    expect(await DirectMessage.countDocuments({ conversationId, text: message })).toBe(1);
  }, 90_000);
});
