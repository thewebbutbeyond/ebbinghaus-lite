import { randomBytes } from "node:crypto";
import { appendFile, readFile, readdir, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { idPattern, inside, loadLibrary, verifyPassword } from "./library.ts";
import { isRecord } from "../src/import.ts";
import type { DeckActivity, StudentActivity, ProgressReport, ReviewAction } from "../src/progression.ts";
import { openProgress } from "./progression.ts";

const cookieName = "ebbinghaus_portal";
const sessionSeconds = 8 * 60 * 60;
const jsonBodyLimit = 4096;
const reviewActions = new Set<unknown>(["ordered", "shuffle", "known", "again", "undo", "next", "restart"]);
const types = {
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  html: "text/html; charset=utf-8",
  txt: "text/plain; charset=utf-8",
} as const;

function json(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(data));
}

function status(response: ServerResponse, code: number): void {
  response.writeHead(code);
  response.end();
}

async function readAssets(root: string) {
  const files = new Map<string, { bytes: Buffer; type: string }>();
  async function add(url: string, filename: string, type: string) {
    const path = await realpath(join(root, filename));
    if (!inside(root, path)) throw new Error("Fichier du build en dehors de son dossier.");
    files.set(url, { bytes: await readFile(path), type });
  }
  await add("/", "index.html", types.html);
  await add("/portal/", "portal/index.html", types.html);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isFile() && entry.name === "LUCIDE-LICENSE.txt") {
      await add("/LUCIDE-LICENSE.txt", entry.name, types.txt);
    }
    if (!entry.isDirectory() || entry.name !== "assets") continue;
    for (const asset of await readdir(join(root, "assets"), { withFileTypes: true })) {
      const match = /^[A-Za-z0-9_-]+\.(js|css)$/.exec(asset.name);
      if (asset.isFile() && match) {
        const name = "assets/" + asset.name;
        await add("/" + name, name, match[1] === "js" ? types.js : types.css);
      }
    }
  }
  return files;
}

function sessionToken(request: IncomingMessage): string | undefined {
  return request.headers.cookie?.match(/(?:^|;\s*)ebbinghaus_portal=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
}

function setCookie(response: ServerResponse, token: string, seconds: number, secure: boolean): void {
  response.setHeader("Set-Cookie",
    cookieName + "=" + token + "; Path=/api; HttpOnly; SameSite=Strict; Max-Age=" + seconds +
    (secure ? "; Secure" : ""));
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown> | null> {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) return null;
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const part: Buffer = chunk;
    bytes += part.length;
    if (bytes > jsonBodyLimit) {
      request.resume();
      return null;
    }
    parts.push(part);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(parts).toString("utf8"));
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
  return null;
}

function documentResponse(request: IncomingMessage, response: ServerResponse, bytes: Buffer, name: string, download: boolean): void {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (character) =>
    "%" + character.charCodeAt(0).toString(16).toUpperCase());
  response.setHeader("Content-Type", "application/pdf");
  response.setHeader("Content-Disposition",
    (download ? "attachment" : "inline") + '; filename="' + ascii + '"; filename*=UTF-8\'\'' + utf8);
  response.setHeader("Accept-Ranges", "bytes");

  const match = request.method === "GET" && /^bytes=(\d*)-(\d*)$/i.exec(request.headers.range ?? "");
  if (match && (match[1] || match[2])) {
    const start = match[1] ? Number(match[1]) : Math.max(0, bytes.length - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(bytes.length - 1, Number(match[2])) : bytes.length - 1;
    if (start > end || start >= bytes.length) {
      response.setHeader("Content-Range", "bytes */" + bytes.length);
      status(response, 416);
      return;
    }
    response.writeHead(206, {
      "Content-Length": end - start + 1,
      "Content-Range": "bytes " + start + "-" + end + "/" + bytes.length,
    });
    response.end(bytes.subarray(start, end + 1));
    return;
  }
  response.writeHead(200, { "Content-Length": bytes.length });
  response.end(request.method === "HEAD" ? undefined : bytes);
}

export async function createPortalServer({ dataDir, distDir, publicOrigin }: {
  dataDir: string;
  distDir: string;
  publicOrigin?: string;
}): Promise<Server> {
  const publicUrl = publicOrigin ? new URL(publicOrigin) : undefined;
  if (publicUrl && (publicUrl.protocol !== "https:" || publicUrl.origin !== publicOrigin)) {
    throw new Error("L’adresse publique doit être une origine HTTPS.");
  }
  const [dataRoot, buildRoot] = await Promise.all([realpath(dataDir), realpath(distDir)]);
  if (inside(buildRoot, dataRoot) || inside(dataRoot, buildRoot)) {
    throw new Error("Le dossier des supports doit être distinct du build.");
  }
  const [library, assets] = await Promise.all([loadLibrary(dataRoot), readAssets(buildRoot)]);
  const accountsById = new Map([...library.accounts.values()].map((account) => [account.id, account]));
  const sessions = new Map<string, { accountId: string; expires: number }>();
  const requestLog = join(dataRoot, "access-requests.jsonl");
  const existingRequests = await readFile(requestLog, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  const submitted = new Set(existingRequests.split("\n").filter(Boolean).map((line) => {
    const record = JSON.parse(line) as { email: string };
    return record.email;
  }));
  const progress = openProgress(dataRoot);
  let requestWrites = Promise.resolve();
  let periodStart = 0;
  let logins = 0;
  let accessRequests = 0;

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cache-Control", "no-store");
    const host = publicUrl?.host ?? "127.0.0.1:" + request.socket.localPort;
    const origin = publicUrl?.origin ?? "http://" + host;
    if (request.headers.host !== host || !request.url?.startsWith("/") || request.url.startsWith("//")) {
      status(response, 400);
      return;
    }
    const url = new URL(request.url, origin);
    if (url.origin !== origin) {
      status(response, 400);
      return;
    }
    const method = request.method;
    const path = url.pathname;
    if (!path.startsWith("/api/")) {
      if (method !== "GET" && method !== "HEAD") {
        status(response, 404);
        return;
      }
      if (path === "/portal") {
        response.setHeader("Location", "/portal/");
        status(response, 308);
        return;
      }
      const access = path === "/access" || path === "/alpha-access";
      const asset = assets.get(access ? "/portal/" : path);
      if (!asset) {
        status(response, 404);
        return;
      }
      if (path === "/portal/" || access) {
        response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
      }
      response.writeHead(200, { "Content-Type": asset.type, "Content-Length": asset.bytes.length });
      response.end(method === "HEAD" ? undefined : asset.bytes);
      return;
    }

    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const token = sessionToken(request);
    const stored = token ? sessions.get(token) : undefined;
    const session = stored && stored.expires > Date.now() ? stored : undefined;
    if (stored && !session && token) sessions.delete(token);

    if (Date.now() - periodStart >= 60_000) {
      periodStart = Date.now();
      logins = 0;
      accessRequests = 0;
    }

    if (path === "/api/public/request-access" && method === "POST") {
      if (request.headers.origin !== origin) return status(response, 403);
      if (++accessRequests > 60) return status(response, 429);
      const body = await readJson(request);
      const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
      const firstName = typeof body?.firstName === "string" ? body.firstName.trim() : "";
      const lastName = typeof body?.lastName === "string" ? body.lastName.trim() : "";
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
          !firstName || firstName.length > 80 || !lastName || lastName.length > 80) {
        return status(response, 400);
      }
      const record = {
        createdAt: new Date().toISOString(), status: "pending", email, firstName, lastName,
        locale: body?.locale === "en" ? "en" : "fr",
        studentLevel: ["secondary", "university", "other"].includes(String(body?.studentLevel))
          ? body?.studentLevel : undefined,
        subscribeToNewsletter: body?.subscribeToNewsletter === true,
      };
      const write = requestWrites.then(async () => {
        if (submitted.has(email)) return;
        await appendFile(requestLog, JSON.stringify(record) + "\n", { mode: 0o600 });
        submitted.add(email);
      });
      requestWrites = write.catch(() => {});
      await write;
      return json(response, 202, { status: "pending" });
    }

    if (path === "/api/session" && (method === "POST" || method === "DELETE")) {
      if (request.headers.origin !== origin) {
        status(response, 403);
        return;
      }
      if (method === "DELETE") {
        if (token) sessions.delete(token);
        setCookie(response, "", 0, !!publicUrl);
        status(response, 204);
        return;
      }
      if (++logins > 60) return status(response, 429);
      const login = await readJson(request);
      const invitation = typeof login?.code === "string"
        ? /^([A-Za-z0-9_-]{1,80})\.([A-Za-z0-9_-]{24})$/.exec(login.code.trim())
        : null;
      const suppliedLogin = login?.username ?? login?.email;
      const identifier = typeof suppliedLogin === "string" && suppliedLogin.length <= 254
        ? suppliedLogin.trim().toLowerCase() : null;
      const password = invitation?.[2] ?? (identifier && typeof login?.password === "string" &&
        login.password.length <= 1024 ? login.password : null);
      if (password === null) {
        status(response, 400);
        return;
      }
      const account = invitation ? accountsById.get(invitation[1]!) : library.accounts.get(identifier!);
      if (!await verifyPassword(password, account?.passwordHash) || !account) {
        status(response, 401);
        return;
      }
      for (const [key, value] of sessions) if (value.expires <= Date.now()) sessions.delete(key);
      if (token) sessions.delete(token);
      const newToken = randomBytes(32).toString("base64url");
      sessions.set(newToken, { accountId: account.id, expires: Date.now() + sessionSeconds * 1000 });
      setCookie(response, newToken, sessionSeconds, !!publicUrl);
      status(response, 204);
      return;
    }

    if (!session) {
      status(response, 401);
      return;
    }
    if (path === "/api/session" && method === "GET") {
      status(response, 204);
      return;
    }
    const viewer = accountsById.get(session.accountId)!;
    const teacher = viewer.role === "teacher";
    const students = library.progressStudents.get(session.accountId);
    if (path === "/api/profile" && method === "GET") {
      return json(response, 200, {
        displayName: viewer.displayName,
        accountLabel: viewer.accountLabel,
        teacher,
        students: [...(students ?? [])].map(id => ({ id, name: accountsById.get(id)!.fullName })),
      });
    }
    if (method === "GET" && (path === "/api/progress" || path.startsWith("/api/progress/"))) {
      const target = path === "/api/progress" ? session.accountId : path.slice("/api/progress/".length);
      if (path !== "/api/progress" && !students?.has(target)) return status(response, 404);
      const name = accountsById.get(target)!.displayName;
      const assigned = library.assignments.get(target)!;
      if (url.searchParams.get("view") === "courses") {
        const courses = [...assigned].map(id => ({ id, title: library.courses.get(id)!.summary.title }));
        return json(response, 200, { name, courses });
      }
      const selected = url.searchParams.get("course");
      if (selected !== null && !assigned.has(selected)) return status(response, 404);
      const requestedDeck = url.searchParams.get("deck");
      if (requestedDeck !== null) {
        if (!selected) return status(response, 404);
        const deck = library.courses.get(selected)!.decks.get(requestedDeck);
        if (!deck) return status(response, 404);
        const cards = progress.cardsToReview(target, selected, deck);
        if (!cards) return json(response, 409, { error: "deck-changed" });
        return json(response, 200, { title: deck.title, cards });
      }
      const report: ProgressReport = { name, courses: [] };
      for (const courseId of selected === null ? assigned : [selected]) {
        const course = library.courses.get(courseId)!;
        if (selected === null && !course.decks.size) continue;
        report.courses.push({
          id: courseId, title: course.summary.title,
          conceptChapters: course.concepts && progress.conceptChapters(target, courseId, course.concepts),
          decks: [...course.decks.values()].map(deck => ({
            id: deck.id, title: deck.title, summary: progress.summary(target, courseId, deck),
          })),
        });
      }
      return json(response, 200, report);
    }
    const assigned = library.assignments.get(session.accountId);
    if (path === "/api/courses" && method === "GET") {
      const courses = [...library.courses.values()].filter((course) => teacher || assigned?.has(course.summary.id));
      const summaries = courses.map(({ summary: { id, title } }) => ({ id, title }));
      if (url.searchParams.get("view") === "home") {
        const activityFor = (accountId: string): DeckActivity[] => {
          const activity: DeckActivity[] = [];
          for (const courseId of library.assignments.get(accountId) ?? []) {
            const course = library.courses.get(courseId)!;
            for (const deck of course.decks.values()) {
              const stats = progress.activity(accountId, courseId, deck);
              if (stats) activity.push({ courseId, courseTitle: course.summary.title,
                deckId: deck.id, title: deck.title, ...stats });
            }
          }
          return activity.sort((a, b) => b.updatedAt - a.updatedAt);
        };
        if (teacher || students?.size) {
          const recent: StudentActivity[] = [];
          for (const studentId of students ?? []) {
            const latest = activityFor(studentId)[0];
            if (latest) recent.push({ ...latest, studentId, studentName: accountsById.get(studentId)!.fullName });
          }
          recent.sort((a, b) => b.updatedAt - a.updatedAt);
          return json(response, 200, { courses: summaries, recent: recent.slice(0, 3) });
        }
        return json(response, 200, { activity: activityFor(session.accountId), hasCourses: courses.length > 0 });
      }
      json(response, 200, { courses: summaries });
      return;
    }
    const [, , collection, courseId, resource, resourceId, ...extra] = path.split("/");
    const course = courseId && idPattern.test(courseId) && (teacher || assigned?.has(courseId)) && library.courses.get(courseId);
    if (collection !== "courses" || !course || extra.length) {
      status(response, 404);
      return;
    }
    if (resource === undefined && method === "GET") {
      json(response, 200, course.summary);
      return;
    }
    if (resource === "decks" && resourceId && method === "GET") {
      const deck = course.decks.get(resourceId);
      if (deck) {
        json(response, 200, { id: deck.id, title: deck.title, cards: deck.cards });
        return;
      }
    }
    if (resource === "progress" && resourceId && (method === "GET" || method === "POST")) {
      const deck = course.decks.get(resourceId);
      if (!deck) return status(response, 404);
      if (!assigned?.has(courseId)) {
        if (method === "POST") return status(response, 404);
        return json(response, 200, { title: deck.title, cards: deck.cards, progress: null });
      }
      if (method === "GET") {
        const review = progress.review(session.accountId, courseId, deck);
        if (!review.progress) return json(response, 409, { error: "deck-changed" });
        return json(response, 200, { title: deck.title, cards: deck.cards, progress: review.progress });
      }
      if (request.headers.origin !== origin) return status(response, 403);
      const body = await readJson(request);
      if (!body || typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) ||
          body.revision < 0 || !reviewActions.has(body.action) || Object.keys(body).length !== 2) {
        return status(response, 400);
      }
      if (!token || sessions.get(token) !== session || session.expires <= Date.now()) return status(response, 401);
      const review = progress.review(session.accountId, courseId, deck, {
        action: body.action as ReviewAction, revision: body.revision,
      });
      if (!review.progress) return json(response, 409, { error: "deck-changed" });
      return json(response, review.conflict ? 409 : 200, review.progress);
    }
    if (resource === "documents" && resourceId && (method === "GET" || method === "HEAD")) {
      const document = course.documents.get(resourceId);
      if (document) {
        documentResponse(request, response, document.bytes, document.filename, url.searchParams.get("download") === "1");
        return;
      }
    }
    status(response, 404);
  }

  const server = createServer({ requestTimeout: 15_000 }, (request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) {
        response.removeHeader("Content-Type");
        response.removeHeader("Content-Disposition");
        response.removeHeader("Accept-Ranges");
        status(response, 500);
      } else response.destroy();
    });
  });
  server.once("close", progress.close);
  return server;
}
