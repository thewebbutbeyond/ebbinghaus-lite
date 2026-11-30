import { createHash } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createCredentials } from "../../server/account.ts";
import { createDemoData, deckTitle, demoTitle, otherTitle } from "../../server/demo.ts";
import { createPortalServer } from "../../server/http.ts";
import type { ReviewAction } from "../../src/progression.ts";

const deckPath = "/portal/#/cours/dirigeables/paquet/balises";
const reviewPath = "/api/courses/dirigeables/progress/balises";
const firstQuestion = "Que signale la balise violette ?";
const secondQuestion = "Quand vérifier le câble ?";
const fullDeck = "Révision complète fictive";
const learnerName = "Lina-Marie";
const learnerFullName = "Lina-Marie Du Pré";
type Credentials = { email: string; password: string };

let root: string;
let dataDir: string;
let server: Server;
let origin: string;
let student: Credentials;
let teacher: Credentials;
let third: Credentials;

async function startServer() {
  server = await createPortalServer({ dataDir, distDir: resolve("dist-portal") });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing local server address");
  origin = "http://127.0.0.1:" + address.port;
}

async function stopServer() {
  if (server?.listening) await new Promise<void>((resolve, reject) =>
    server.close(error => error ? reject(error) : resolve()));
}

test.beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ebbinghaus-progression-test-"));
  dataDir = join(root, "private");
  const [alice, sam] = await createDemoData(dataDir);
  student = alice!;
  third = sam!;
  const { password, passwordHash } = await createCredentials();
  teacher = { email: "teacher@example.test", password };
  const manifestPath = join(dataDir, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const learner = manifest.accounts.find((account: { id: string }) => account.id === "alice");
  learner.displayName = learnerName;
  learner.fullName = learnerFullName;
  manifest.accounts.push({ id: "teacher", email: teacher.email, displayName: "Camille", fullName: "Camille Martin", passwordHash, role: "teacher", progressStudents: ["alice"] });
  manifest.assignments.push({ accountId: "sam", courseId: "dirigeables" });
  manifest.assignments.push({ accountId: "alice", courseId: "phares" });
  manifest.courses.push({ id: "inedit", title: "Cours non attribué" });
  manifest.courses[0].decks.push({ id: "complete", title: fullDeck, file: "supports/balises.json" });
  await writeFile(manifestPath, JSON.stringify(manifest));
  await startServer();
});

test.afterEach(async () => {
  await stopServer();
  if (root) await rm(root, { recursive: true, force: true });
});

async function signIn(page: Page, user: Credentials, path = "/portal/") {
  await page.goto(origin + path);
  await page.getByLabel("Nom d’utilisateur").fill(user.email);
  await page.getByLabel("Mot de passe").fill(user.password);
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).toHaveURL(origin + path);
}

async function report(page: Page, label: string) {
  if (label === "Ma progression") {
    await page.getByRole("link", { name: label, exact: true }).click();
    await expect(page.locator("#portal-back")).toBeHidden();
  } else {
    await page.locator("#student-nav").getByRole("link", { name: "Mes élèves" }).click();
    await expect(page.getByText(learnerFullName, { exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Ouvrir — " + learnerFullName, exact: true }).click();
    await expect(page.locator("#portal-back")).toHaveText("Mes élèves");
    await page.locator("#portal-back").click();
    await page.getByRole("link", { name: "Ouvrir — " + learnerFullName, exact: true }).click();
  }
  await expect(page.getByRole("heading", { name: label, exact: true })).toBeVisible();
  await expect(page.getByText(learnerFullName, { exact: false })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: deckTitle })).toHaveCount(0);
  await page.getByRole("link", { name: "Ouvrir — " + otherTitle }).click();
  await expect(page.getByText("Aucun paquet de flashcards pour ce cours.")).toBeVisible();
  await page.locator("#portal-back").click();
  await page.getByRole("link", { name: "Ouvrir — " + demoTitle }).click();
  await expect(page.getByRole("heading", { name: demoTitle, exact: true })).toBeVisible();
  await expect(page.locator("#portal-back")).toHaveText(label);
  await expect(page.getByRole("heading", { name: label, exact: true })).toHaveCount(0);
}

async function checkProgress(page: Page, lines: string | string[], difficulties: string[], title = deckTitle) {
  const deck = page.locator(".portal-item").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
  for (const line of [lines].flat()) await expect(deck.getByText(line, { exact: true })).toBeVisible();
  const consult = deck.getByRole("link", { name: /Consulter les cartes à revoir/ });
  if (difficulties.length) {
    await expect(deck.getByText(`📖 ${difficulties.length} carte${difficulties.length === 1 ? "" : "s"} à revoir`, { exact: true })).toBeVisible();
    await expect(consult).toBeVisible();
    for (const question of difficulties) await expect(deck.getByText(question, { exact: true })).toHaveCount(0);
  } else {
    await expect(consult).toHaveCount(0);
  }
}

async function rate(page: Page, label: "J’ai trouvé" | "À revoir") {
  await page.getByRole("button", { name: /Révéler la réponse/ }).click();
  await page.getByRole("button", { name: label, exact: true }).click();
}

async function command(page: Page, action: ReviewAction, revision: number, path = reviewPath) {
  return page.request.post(origin + path, { headers: { Origin: origin }, data: { action, revision } });
}

test("two accounts see 50% in one session, then 100% in two sessions, with cross-device resume and durable undo", async ({ page, browser }, info) => {
  const otherDevice = await browser.newContext(info.project.use);
  const teacherContext = await browser.newContext(info.project.use);
  const teacherPage = await teacherContext.newPage();
  const resumed = await otherDevice.newPage();
  try {
    await test.step("Première réponse enregistrée, prochaine carte reprise dans un autre contexte", async () => {
      await signIn(page, student, deckPath);
      await page.getByRole("button", { name: "Non", exact: true }).click();
      await expect(page.locator(".question-text")).toHaveText(firstQuestion);
      await rate(page, "J’ai trouvé");
      await expect(page.locator(".question-text")).toHaveText(secondQuestion);
      await page.close();
      await signIn(resumed, student, deckPath);
      await expect(resumed.locator(".question-text")).toHaveText(secondQuestion);
      await expect(resumed.getByText("1 carte restante")).toBeVisible();
      await expect(resumed.getByRole("button", { name: "Recommencer" })).toHaveCount(0);
      await signIn(teacherPage, teacher);
      await report(teacherPage, "Progression de " + learnerName);
      await checkProgress(teacherPage, ["💪 1 carte maîtrisée sur 2 • 50 %", "📘 Aucune séance terminée"], []);
    });

    await test.step("Les deux bilans distinguent le score, la séance terminée et la question à revoir", async () => {
      await rate(resumed, "À revoir");
      await expect(resumed.getByRole("heading", { name: "Séance terminée" })).toBeVisible();
      await report(resumed, "Ma progression");
      await checkProgress(resumed, ["💪 1 carte maîtrisée sur 2 • 50 %", "📘 1 séance terminée"], [secondQuestion]);
      await checkProgress(resumed, ["💪 0 carte maîtrisée sur 2 • 0 %", "📘 Aucune séance terminée"], [], fullDeck);
      await expect(resumed.getByText(/Paquet maîtrisé|Révisions depuis la maîtrise/)).toHaveCount(0);
      await teacherPage.reload();
      await checkProgress(teacherPage, ["💪 1 carte maîtrisée sur 2 • 50 %", "📘 1 séance terminée"], [secondQuestion]);
    });

    await test.step("Annuler après navigation rouvre la séance et retire la difficulté", async () => {
      await resumed.goto(origin + deckPath);
      await resumed.getByRole("button", { name: "Annuler" }).click();
      await expect(resumed.locator(".answer-question")).toHaveText(secondQuestion);
      await teacherPage.reload();
      await checkProgress(teacherPage, ["💪 1 carte maîtrisée sur 2 • 50 %", "📘 Aucune séance terminée"], []);
      await resumed.getByRole("button", { name: "À revoir" }).click();
      await expect(resumed.getByText("💪 1 carte maîtrisée sur 2 • 50 %")).toBeVisible();
    });

    await test.step("La deuxième séance contient une carte et les deux bilans atteignent 100 %", async () => {
      await resumed.getByRole("button", { name: "Séance suivante" }).click();
      await expect(resumed.locator(".question-text")).toHaveText(secondQuestion);
      await expect(resumed.getByText("1 carte restante")).toBeVisible();
      await rate(resumed, "J’ai trouvé");
      await expect(resumed.getByRole("heading", { name: "Paquet terminé" })).toBeVisible();
      await expect(resumed.getByRole("button", { name: "Séance suivante" })).toHaveCount(0);
      await report(resumed, "Ma progression");
      await checkProgress(resumed, "💪 2 cartes maîtrisées sur 2 • 100 %", []);
      await teacherPage.reload();
      await checkProgress(teacherPage, "💪 2 cartes maîtrisées sur 2 • 100 %", []);
      for (const reportPage of [resumed, teacherPage]) {
        await expect(reportPage.getByText("🎉 Paquet maîtrisé en 2 séances !", { exact: true })).toBeVisible();
        await expect(reportPage.getByText("📖 Révisions depuis la maîtrise : aucune", { exact: true })).toBeVisible();
        await expect(reportPage.getByText(/^📅 Dernière séance : 1 sur 1 · /)).toBeVisible();
      }
    });

    await test.step("Un serveur recréé avec le même dossier retrouve les deux bilans et l’annulation finale", async () => {
      await stopServer();
      await startServer();
      await signIn(resumed, student, "/portal/#/progression/cours/dirigeables");
      await checkProgress(resumed, "💪 2 cartes maîtrisées sur 2 • 100 %", []);
      await signIn(teacherPage, teacher, "/portal/#/progression/alice/cours/dirigeables");
      await checkProgress(teacherPage, "💪 2 cartes maîtrisées sur 2 • 100 %", []);
      await resumed.goto(origin + deckPath);
      await resumed.getByRole("button", { name: "Annuler" }).click();
      await expect(resumed.locator(".answer-question")).toHaveText(secondQuestion);
      await teacherPage.reload();
      await checkProgress(teacherPage, ["💪 1 carte maîtrisée sur 2 • 50 %", "📘 1 séance terminée"], [secondQuestion]);
      await resumed.getByRole("button", { name: "J’ai trouvé" }).click();
      await expect(resumed.getByText("💪 2 cartes maîtrisées sur 2 • 100 %")).toBeVisible();
    });
  } finally {
    await Promise.all([otherDevice.close(), teacherContext.close()]);
  }
});

test("missed cards can be consulted with the teacher while a session is unfinished", async ({ page, browser }, info) => {
  const teacherContext = await browser.newContext(info.project.use);
  const teacherPage = await teacherContext.newPage();
  const reportPath = "/portal/#/progression/cours/dirigeables";
  const teacherPath = "/portal/#/progression/alice/cours/dirigeables";
  const consultName = "Consulter les cartes à revoir — " + deckTitle;
  const snapshot = async () => (await (await page.request.get(origin + reviewPath)).json()).progress;
  try {
    await signIn(page, student, deckPath);
    await page.getByRole("button", { name: "Non", exact: true }).click();
    await rate(page, "À revoir");
    await expect(page.locator(".question-text")).toHaveText(secondQuestion);
    const unfinished = await snapshot();

    await page.goto(origin + reportPath);
    await signIn(teacherPage, teacher, teacherPath);
    for (const viewer of [page, teacherPage]) {
      const consult = viewer.getByRole("link", { name: consultName, exact: true });
      const row = viewer.locator(".portal-difficulty-row").filter({ has: consult });
      await expect(row.getByText("📖 1 carte à revoir")).toBeVisible();
      const box = await row.boundingBox();
      const label = await row.locator("p").boundingBox();
      const button = await consult.boundingBox();
      expect(button!.height).toBeGreaterThanOrEqual(44);
      if (info.project.use.isMobile) expect(button!.x + button!.width).toBeCloseTo(box!.x + box!.width, 0);
      else expect(button!.x - label!.x - label!.width).toBeCloseTo(12, 0);
      await consult.click();
      await expect(viewer.locator(".answer-question")).toHaveText(firstQuestion);
      await expect(viewer.locator(".answer-text")).toHaveText("Une aire d’amarrage libre.");
      await expect(viewer.locator("#portal-view button")).toHaveCount(0);
      await viewer.getByRole("link", { name: "Retour au bilan" }).click();
      await expect(consult).toBeVisible();
    }
    expect(await snapshot()).toEqual(unfinished);
    await page.goto(origin + deckPath);
    await expect(page.locator(".question-text")).toHaveText(secondQuestion);
    await rate(page, "À revoir");
    await expect(page.getByRole("heading", { name: "Séance terminée" })).toBeVisible();
    const finished = await snapshot();

    await teacherPage.reload();
    await expect(teacherPage.getByText("📖 2 cartes à revoir")).toBeVisible();
    await teacherPage.getByRole("link", { name: consultName, exact: true }).click();
    const previous = teacherPage.getByRole("button", { name: "Carte précédente" });
    const next = teacherPage.getByRole("button", { name: "Carte suivante" });
    await expect(previous).toBeDisabled();
    await expect(teacherPage.locator(".portal-reader-nav")).toContainText("1 sur 2");
    await next.click();
    await expect(teacherPage.locator(".answer-question")).toHaveText(secondQuestion);
    await expect(teacherPage.locator(".answer-text")).toHaveText("Avant chaque départ.");
    await expect(next).toBeDisabled();
    await previous.click();
    await expect(teacherPage.locator(".answer-question")).toHaveText(firstQuestion);
    expect(await snapshot()).toEqual(finished);
  } finally {
    await teacherContext.close();
  }
});

test("all cards can wait for the next session; concurrent replay cannot count a session twice", async ({ page }) => {
  await signIn(page, student, deckPath);
  await page.getByRole("button", { name: "Oui", exact: true }).click();
  const first = await page.locator(".question-text").textContent();
  expect([firstQuestion, secondQuestion]).toContain(first);
  await rate(page, "À revoir");
  await expect(page.locator(".question-text")).toHaveText(first === firstQuestion ? secondQuestion : firstQuestion);
  const current = await (await page.request.get(origin + reviewPath)).json();
  const results = await Promise.all([command(page, "again", current.progress.revision), command(page, "again", current.progress.revision)]);
  expect(results.map(result => result.status()).sort()).toEqual([200, 409]);
  const summaries = await Promise.all(results.map(async result => (await result.json()).summary));
  expect(summaries[0]).toEqual({
    mastered: 0, total: 2, sessions: 1, difficulties: [firstQuestion, secondQuestion],
    firstMastery: null, revisions: 0, lastSession: { known: 0, total: 2, completedAt: expect.any(Number) },
  });
  expect(summaries[1]).toEqual(summaries[0]);
  await page.reload();
  await expect(page.getByText("💪 0 carte maîtrisée sur 2 • 0 %")).toBeVisible();
  await page.getByRole("button", { name: "Séance suivante" }).click();
  await expect(page.getByText("2 cartes restantes")).toBeVisible();
  await expect(page.locator(".question-text")).toHaveText(firstQuestion);
  await page.getByRole("button", { name: "Annuler" }).click();
  await expect(page.locator(".answer-question")).toHaveText(first === firstQuestion ? secondQuestion : firstQuestion);
  expect((await command(page, "again", current.progress.revision)).status()).toBe(409);
  const reopened = await (await page.request.get(origin + reviewPath)).json();
  expect(reopened.progress.summary.sessions).toBe(0);
  expect(reopened.progress.summary.difficulties).toEqual([first]);
});

test("unlinked accounts cannot read the student report or change student progress", async ({ page, browser, request }, info) => {
  const teacherContext = await browser.newContext(info.project.use);
  const thirdContext = await browser.newContext(info.project.use);
  try {
    const teacherPage = await teacherContext.newPage();
    const thirdPage = await thirdContext.newPage();
    await signIn(page, student, deckPath);
    await page.getByRole("button", { name: "Non", exact: true }).click();
    await rate(page, "J’ai trouvé");
    await expect(page.locator(".question-text")).toHaveText(secondQuestion);
    await signIn(teacherPage, teacher);
    await signIn(thirdPage, third);
    expect((await request.get(origin + "/api/progress")).status()).toBe(401);
    expect((await request.get(origin + reviewPath)).status()).toBe(401);
    expect((await thirdPage.request.get(origin + "/api/progress/alice")).status()).toBe(404);
    const readCards = "/api/progress/alice?course=dirigeables&deck=balises";
    expect((await request.get(origin + readCards)).status()).toBe(401);
    expect((await thirdPage.request.get(origin + readCards)).status()).toBe(404);
    expect((await teacherPage.request.get(origin + "/api/progress/alice?course=inedit&deck=balises")).status()).toBe(404);
    expect((await (await thirdPage.request.get(origin + "/api/profile")).json()).students).toEqual([]);
    expect((await teacherPage.request.get(origin + "/api/progress/sam")).status()).toBe(404);
    expect((await page.request.get(origin + "/api/progress/sam")).status()).toBe(404);
    expect((await command(teacherPage, "known", 2)).status()).toBe(404);
    expect((await command(thirdPage, "known", 2, "/api/progress/alice")).status()).toBe(404);
    expect((await page.request.post(origin + reviewPath, { data: { action: "known", revision: 2 } })).status()).toBe(403);
    await thirdPage.goto(origin + "/portal/#/progression/alice");
    await expect(thirdPage.getByRole("heading", { name: "Ressource indisponible" })).toBeVisible();
    await report(thirdPage, "Ma progression");
    await checkProgress(thirdPage, ["💪 0 carte maîtrisée sur 2 • 0 %", "📘 Aucune séance terminée"], []);
    expect((await command(thirdPage, "ordered", 0)).status()).toBe(200);
    expect((await command(thirdPage, "again", 1)).status()).toBe(200);
    await report(teacherPage, "Progression de " + learnerName);
    await checkProgress(teacherPage, ["💪 1 carte maîtrisée sur 2 • 50 %", "📘 Aucune séance terminée"], []);
  } finally {
    await Promise.all([thirdContext.close(), teacherContext.close()]);
  }
});

test("a changed deck retains its saved progress and other decks stay available", async ({ page }) => {
  await signIn(page, student, deckPath);
  await page.getByRole("button", { name: "Non", exact: true }).click();
  await rate(page, "J’ai trouvé");
  await expect(page.locator(".question-text")).toHaveText(secondQuestion);
  const deckFile = join(dataDir, "supports", "balises.json");
  const original = await readFile(deckFile, "utf8");
  const separateDeckFile = join(dataDir, "supports", "complete.json");
  await writeFile(separateDeckFile, original);
  const manifestFile = join(dataDir, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  manifest.courses[0].decks.find((deck: { id: string }) => deck.id === "complete").file = "supports/complete.json";
  await writeFile(manifestFile, JSON.stringify(manifest));
  await stopServer();
  await writeFile(deckFile, JSON.stringify(JSON.parse(original).reverse()));
  await startServer();
  await signIn(page, student, deckPath);
  await expect(page.getByRole("heading", { name: "Paquet modifié" })).toBeVisible();
  expect((await command(page, "known", 2)).status()).toBe(409);
  await report(page, "Ma progression");
  await checkProgress(page, ["💪 0 carte maîtrisée sur 2 • 0 %", "📘 Aucune séance terminée"], [], fullDeck);

  await stopServer();
  await writeFile(deckFile, original);
  await startServer();
  await signIn(page, student, deckPath);
  await expect(page.locator(".question-text")).toHaveText(secondQuestion);
  await report(page, "Ma progression");
  await checkProgress(page, ["💪 1 carte maîtrisée sur 2 • 50 %", "📘 Aucune séance terminée"], []);
});

test("le professeur consulte le catalogue entier et les cartes, l’élève retrouve ses cours attribués", async ({ page, browser }, info) => {
  await signIn(page, teacher);
  const viewer = page.locator("#portal-account-name");
  await expect(viewer).toHaveText("Camille M.");
  await expect(viewer).toBeVisible();
  const open = (title: string) => page.getByRole("link", { name: "Ouvrir — " + title });
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Où en sont vos élèves ?");
  await page.locator("#student-nav").getByRole("link", { name: "Mes cours" }).click();
  await open("Cours non attribué").click();
  await expect(page.getByRole("heading", { name: "Cours non attribué" })).toBeVisible();
  await page.locator("#student-nav").getByRole("link", { name: "Mes cours" }).click();
  await open(demoTitle).click();
  await open(deckTitle).click();
  await page.getByText(firstQuestion, { exact: true }).click();
  await expect(page.getByText("Une aire d’amarrage libre.")).toBeVisible();
  await report(page, "Progression de " + learnerName);
  await expect(viewer).toHaveText("Camille M.");
  const pupil = await browser.newContext(info.project.use);
  try {
    const learner = await pupil.newPage();
    await signIn(learner, student);
    await expect(learner.locator("#portal-account-name")).toHaveText("Lina-Marie D. P.");
    await expect(learner.locator("#portal-account > summary")).toHaveAccessibleName("Compte de Lina-Marie D. P.");
    await learner.locator("#student-nav a[href='#/cours']").click();
    await expect(learner.getByRole("link", { name: "Ouvrir — " + demoTitle })).toBeVisible();
    await expect(learner.getByText("Cours non attribué")).toHaveCount(0);
    await report(learner, "Ma progression");
    await learner.getByRole("navigation", { name: "Navigation principale" }).getByRole("link", { name: "Mes cours" }).click();
    await expect(learner.getByRole("heading", { name: "Mes cours" })).toBeVisible();
  } finally {
    await pupil.close();
  }
});


test("un paquet maîtrisé avant la mise à jour relance toutes les cartes et isole les révisions", async ({ page, browser }, info) => {
  await signIn(page, student, deckPath);
  for (const [revision, action] of (["ordered", "known", "again", "next", "known"] as const).entries()) {
    expect((await command(page, action, revision)).status()).toBe(200);
  }
  await stopServer();
  const database = new DatabaseSync(join(dataDir, "progress", "progress.sqlite3"));
  database.exec(`UPDATE deck_progress
    SET state = json_remove(state, '$.firstMastery', '$.lastSession', '$.session', '$.last.session', '$.last.previousSession')`);
  database.close();
  await startServer();

  await signIn(page, student, deckPath);
  await expect(page.getByText("🎉 Paquet maîtrisé en 2 séances !")).toBeVisible();
  await expect(page.getByText("📖 Révisions depuis la maîtrise : aucune")).toBeVisible();
  await expect(page.getByText("Dernière séance", { exact: false })).toHaveCount(0);
  await page.getByRole("button", { name: "Réviser à nouveau" }).click();
  await expect(page.getByText("2 cartes restantes")).toBeVisible();
  await expect(page.locator(".question-text")).toHaveText(firstQuestion);
  expect((await command(page, "restart", 6)).status()).toBe(409);
  await rate(page, "À revoir");
  await page.reload();
  await expect(page.locator(".question-text")).toHaveText(secondQuestion);
  await rate(page, "J’ai trouvé");
  await expect(page.getByText("📖 Révisions depuis la maîtrise : 1 séance")).toBeVisible();
  await expect(page.getByText("📅 Dernière séance : 1 sur 2")).toBeVisible();
  await expect(page.getByText(firstQuestion, { exact: true })).toBeVisible();

  const teacherContext = await browser.newContext(info.project.use);
  const otherContext = await browser.newContext(info.project.use);
  try {
    const teacherPage = await teacherContext.newPage();
    await signIn(teacherPage, teacher, "/portal/#/progression/alice/cours/dirigeables");
    await report(page, "Ma progression");
    for (const reportPage of [page, teacherPage]) {
      await expect(reportPage.getByText("🎉 Paquet maîtrisé en 2 séances !", { exact: true })).toBeVisible();
      await expect(reportPage.getByText("📖 Révisions depuis la maîtrise : 1 séance", { exact: true })).toBeVisible();
      await expect(reportPage.getByText(/^📅 Dernière séance : 1 sur 2 · /)).toBeVisible();
      await checkProgress(reportPage, "💪 1 carte maîtrisée sur 2 • 50 %", [firstQuestion]);
    }
    const other = await otherContext.newPage();
    await signIn(other, third, deckPath);
    expect((await command(other, "restart", 0)).status()).toBe(409);
    const initial = await (await other.request.get(origin + reviewPath)).json();
    expect(initial.progress.summary).toMatchObject({ firstMastery: null, revisions: 0, lastSession: null });

    await page.goto(origin + deckPath);
    await page.getByRole("button", { name: "Annuler" }).click();
    await expect(page.locator(".answer-question")).toHaveText(secondQuestion);
    const resumed = await (await page.request.get(origin + reviewPath)).json();
    expect(resumed.progress.summary).toMatchObject({ firstMastery: 2, revisions: 0, lastSession: null, difficulties: [firstQuestion] });
    await page.getByRole("button", { name: "J’ai trouvé" }).click();
    await page.getByRole("button", { name: "Séance suivante" }).click();
    await expect(page.locator(".question-text")).toHaveText(firstQuestion);
    await expect(page.getByText("1 carte restante")).toBeVisible();
    await rate(page, "J’ai trouvé");
    await report(page, "Ma progression");
    await teacherPage.reload();
    for (const reportPage of [page, teacherPage]) {
      await expect(reportPage.getByText("📖 Révisions depuis la maîtrise : 2 séances", { exact: true })).toBeVisible();
      await expect(reportPage.getByText(/^📅 Dernière séance : 1 sur 1 · /)).toBeVisible();
    }
    await page.goto(origin + deckPath);
    await page.getByRole("button", { name: "Réviser à nouveau" }).click();
    await expect(page.getByText("2 cartes restantes")).toBeVisible();
  } finally {
    await Promise.all([teacherContext.close(), otherContext.close()]);
  }
});

test("la dernière séance conserve son score et sa date lors d’une reprise ou d’une annulation", async ({ page, browser }, info) => {
  await stopServer();
  const cards = Array.from({ length: 10 }, (_, index) => ({ question: "Carte " + (index + 1), answer: "Réponse" }));
  await writeFile(join(dataDir, "supports", "balises.json"), JSON.stringify(cards));
  await startServer();

  const reportPath = "/portal/#/progression/cours/dirigeables";
  const teacherPath = "/portal/#/progression/alice/cours/dirigeables";
  const teacherContext = await browser.newContext({ ...info.project.use, timezoneId: "Europe/Brussels" });
  const learnerContext = await browser.newContext({ ...info.project.use, timezoneId: "UTC" });
  try {
    const learnerReport = await learnerContext.newPage();
    const teacherReport = await teacherContext.newPage();
    await signIn(page, student, deckPath);
    await signIn(learnerReport, student, reportPath);
    await signIn(teacherReport, teacher, teacherPath);
    await page.getByRole("button", { name: "Non", exact: true }).click();
    const beforeCompletion = Date.now();
    for (const [index] of cards.entries()) await rate(page, index === 9 ? "À revoir" : "J’ai trouvé");
    await expect(page.getByRole("heading", { name: "Séance terminée" })).toBeVisible();

    const lastSession = async () => (await (await page.request.get(origin + reviewPath)).json()).progress.summary.lastSession;
    const completed = await lastSession();
    expect(completed).toMatchObject({ known: 9, total: 10 });
    expect(completed.completedAt).toBeGreaterThanOrEqual(beforeCompletion);
    expect(completed.completedAt).toBeLessThanOrEqual(Date.now());

    const database = new DatabaseSync(join(dataDir, "progress", "progress.sqlite3"));
    const prior = { known: 9, total: 10, completedAt: Date.parse("2026-11-29T17:42:00Z") };
    const score = "📅 Dernière séance : 9 sur 10";
    const checkPrior = async () => {
      await learnerReport.reload();
      await teacherReport.reload();
      await expect(learnerReport.getByText(score + " · 29 nov. 2026 à 17 h 42", { exact: true })).toBeVisible();
      await expect(teacherReport.getByText(score + " · 29 nov. 2026 à 18 h 42", { exact: true })).toBeVisible();
    };
    try {
      database.exec("UPDATE deck_progress SET state = json_remove(state, '$.lastSession.completedAt')");
      for (const reportPage of [learnerReport, teacherReport]) {
        await reportPage.reload();
        await expect(reportPage.getByText(score, { exact: true })).toBeVisible();
      }
      database.prepare("UPDATE deck_progress SET state = json_set(state, '$.lastSession.completedAt', ?)").run(prior.completedAt);
    } finally {
      database.close();
    }

    await page.getByRole("button", { name: "Séance suivante" }).click();
    await page.reload();
    await expect(page.getByText("1 carte restante")).toBeVisible();
    expect(await lastSession()).toEqual(prior);
    await checkPrior();

    await rate(page, "À revoir");
    await expect(page.getByText(/^📅 Dernière séance : 0 sur 1 · /)).toBeVisible();
    expect(await lastSession()).toMatchObject({ known: 0, total: 1, completedAt: expect.any(Number) });
    await page.reload();
    await page.getByRole("button", { name: "Annuler" }).click();
    await expect(page.locator(".answer-question")).toBeVisible();
    expect(await lastSession()).toEqual(prior);
    await checkPrior();

    await page.getByRole("button", { name: "J’ai trouvé" }).click();
    await expect(page.getByText(/^📅 Dernière séance : 1 sur 1 · /)).toBeVisible();
    const final = await lastSession();
    expect(final).toMatchObject({ known: 1, total: 1, completedAt: expect.any(Number) });
    for (const reportPage of [learnerReport, teacherReport]) {
      await reportPage.reload();
      const result = reportPage.getByText(/^📅 Dernière séance : 1 sur 1 · /);
      await expect(result.locator("time")).toHaveAttribute("datetime", new Date(final.completedAt).toISOString());
    }
  } finally {
    await Promise.all([learnerContext.close(), teacherContext.close()]);
  }
});

test("la vue par notion répartit les réponses du paquet global entre les chapitres", async ({ page, browser }, info) => {
  await stopServer();
  const supports = join(dataDir, "supports");
  const cards = JSON.parse(await readFile(join(supports, "balises.json"), "utf8"));
  const introduction = { question: "Question du chapitre 0", answer: "Introduction fictive" };
  const thirdCard = { question: "Quelle balise éclaire le port ?", answer: "La balise bleue" };
  const fourthCard = { question: "Quel câble utiliser au port ?", answer: "Le câble court" };
  const portCards = [thirdCard, fourthCard];
  const conceptTitle = "Reconnaître les balises";
  const otherConceptTitle = "Choisir un câble en fonction des contraintes de longueur, de signal et de navigation dans le port";
  const introTitle = "Chapitre 0 · Introduction";
  const portTitle = "Chapitre 2 · Au port";
  const fingerprint = (deck: unknown) => createHash("sha256").update(JSON.stringify(deck)).digest("hex");
  await writeFile(join(supports, "global.json"), JSON.stringify([cards[0], fourthCard, cards[1], thirdCard, introduction]));
  await writeFile(join(supports, "intro.json"), JSON.stringify([introduction]));
  await writeFile(join(supports, "port.json"), JSON.stringify(portCards));
  await writeFile(join(dataDir, "concepts.json"), JSON.stringify({
    overviewDeck: "complete",
    concepts: [{ id: "navigation", title: conceptTitle }, { id: "cables", title: otherConceptTitle }],
    chapters: {
      port: { fingerprint: fingerprint(portCards), ids: ["navigation", "cables"] },
      balises: { fingerprint: fingerprint(cards), ids: ["navigation", "navigation"] },
    },
  }));
  const manifestPath = join(dataDir, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const course = manifest.courses[0];
  const courseTitle = "Navigation aérienne et principes de sécurité pour les équipages de dirigeables";
  course.title = courseTitle;
  course.conceptsFile = "concepts.json";
  course.decks.find((deck: { id: string }) => deck.id === "complete").file = "supports/global.json";
  course.decks.unshift({ id: "intro", title: introTitle, file: "supports/intro.json" });
  course.decks.push({ id: "port", title: portTitle, file: "supports/port.json" });
  await writeFile(manifestPath, JSON.stringify(manifest));
  await startServer();

  const reportPath = "/portal/#/progression/cours/dirigeables";
  const reportApi = "/api/progress?course=dirigeables";
  const overviewPath = "/api/courses/dirigeables/progress/complete";
  await signIn(page, student, reportPath);
  const send = async (actions: ReviewAction[], path: string, revision = 0) => {
    for (const [offset, action] of actions.entries()) {
      expect((await command(page, action, revision + offset, path)).status()).toBe(200);
    }
  };
  const readChapters = async () => (await (await page.request.get(origin + reportApi)).json()).courses[0].conceptChapters;
  await send(["ordered", "again", "known", "known", "again", "again"], overviewPath);
  await send(["ordered", "known"], "/api/courses/dirigeables/progress/intro");
  expect(await readChapters()).toEqual([
    { id: "intro", title: introTitle, concepts: [] },
    { id: "balises", title: deckTitle, concepts: [
      { id: "navigation", title: conceptTitle, mastered: 1, total: 2, difficulties: [firstQuestion] },
    ] },
    { id: "port", title: portTitle, concepts: [
      { id: "navigation", title: conceptTitle, mastered: 0, total: 1, difficulties: [thirdCard.question] },
      { id: "cables", title: otherConceptTitle, mastered: 1, total: 1, difficulties: [] },
    ] },
  ]);
  await send(["ordered", "known", "again"], reviewPath);

  await stopServer();
  const database = new DatabaseSync(join(dataDir, "progress", "progress.sqlite3"));
  database.exec("UPDATE deck_progress SET state = json_remove(state, '$.ratingsAt', '$.last.previousRatedAt')");
  database.close();
  await startServer();

  async function checkChapterView(reportPage: Page, score: string, questions: string[]) {
    const toggle = reportPage.getByRole("button", { name: "Filtrer la progression" });
    const byChapter = reportPage.getByRole("button", { name: "Par chapitre", exact: true });
    const byConcept = reportPage.getByRole("button", { name: "Par notion", exact: true });
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveText("Filtrer");
    await expect(toggle.locator("svg")).toBeVisible();
    const heading = reportPage.getByRole("heading", { name: courseTitle, exact: true });
    await expect(heading).toBeVisible();
    const titleBounds = (await heading.boundingBox())!;
    const filterBounds = (await toggle.boundingBox())!;
    expect(titleBounds.x + titleBounds.width).toBeLessThan(filterBounds.x);
    expect(filterBounds.x + filterBounds.width).toBeLessThanOrEqual(reportPage.viewportSize()!.width);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(byChapter).toBeHidden();
    await expect(byConcept).toBeHidden();
    await expect(reportPage.getByText("🎉 Paquet maîtrisé en 1 séance !", { exact: true })).toBeVisible();

    await toggle.focus();
    await reportPage.keyboard.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(byChapter).toHaveAttribute("aria-pressed", "true");
    await expect(byConcept).toHaveAttribute("aria-pressed", "false");
    await reportPage.keyboard.press("Tab");
    await expect(byChapter).toBeFocused();
    await reportPage.keyboard.press("Escape");
    await expect(toggle).toBeFocused();
    await expect(byChapter).toBeHidden();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    if (info.project.use.hasTouch) {
      await toggle.tap();
      await reportPage.getByRole("heading", { level: 1 }).tap();
    } else {
      await toggle.click();
      await reportPage.getByRole("heading", { level: 1 }).click();
    }
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    await toggle.focus();
    await reportPage.keyboard.press("Space");
    await reportPage.keyboard.press("Tab");
    await reportPage.keyboard.press("Tab");
    await expect(byConcept).toBeFocused();
    await reportPage.keyboard.press("Enter");
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    const chapters = reportPage.locator(".portal-concept-chapter");
    await expect(chapters.locator(":scope > h2")).toHaveText([introTitle, deckTitle, portTitle]);
    await expect(chapters.nth(0).getByText("Aucune notion classée pour ce chapitre.")).toBeVisible();
    await expect(chapters.nth(1).getByRole("heading", { name: conceptTitle })).toBeVisible();
    await expect(chapters.nth(1).getByText(score, { exact: true })).toBeVisible();
    await expect(chapters.nth(2).getByRole("heading", { name: conceptTitle })).toBeVisible();
    await expect(chapters.nth(2).getByRole("heading", { name: otherConceptTitle })).toBeVisible();
    await expect(chapters.nth(2).getByText("1 sur 1 · 100 %", { exact: true })).toBeVisible();

    const difficultyToggle = chapters.nth(1).locator("summary").filter({ hasText: `À revoir (${questions.length})` });
    await difficultyToggle.focus();
    await reportPage.keyboard.press("Enter");
    const difficulties = chapters.nth(1).locator("details[open] ul li");
    await expect(difficulties).toHaveText(questions);
    await expect(difficulties.first()).toBeVisible();
    const shared = chapters.nth(2).locator(".portal-concept").filter({ has: reportPage.getByRole("heading", { name: conceptTitle }) });
    await expect(shared.getByText("0 sur 1 · 0 %", { exact: true })).toBeVisible();
    await shared.getByText("À revoir (1)", { exact: true }).click();
    const localDifficulty = shared.locator("details[open] ul li");
    await expect(localDifficulty).toHaveText([thirdCard.question]);
    await expect(localDifficulty).toBeVisible();
    await expect(reportPage.getByText(introduction.question, { exact: true })).toHaveCount(0);
    await expect.poll(() => reportPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await toggle.click();
    await expect(byConcept).toHaveAttribute("aria-pressed", "true");
    await expect(byChapter).toHaveAttribute("aria-pressed", "false");
    await byChapter.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(reportPage.getByText("🎉 Paquet maîtrisé en 1 séance !", { exact: true })).toBeVisible();
    await expect(chapters).toHaveCount(0);
  }

  await signIn(page, student, reportPath);
  await checkChapterView(page, "1 sur 2 · 50 %", [secondQuestion]);
  await send(["next", "again"], overviewPath, 6);
  const newer = await readChapters();
  expect(newer[1].concepts[0]).toMatchObject({ mastered: 0, total: 2, difficulties: [firstQuestion, secondQuestion] });
  expect(newer[2].concepts[0]).toMatchObject({ mastered: 0, total: 1, difficulties: [thirdCard.question] });

  await page.reload();
  await checkChapterView(page, "0 sur 2 · 0 %", [firstQuestion, secondQuestion]);
  const teacherContext = await browser.newContext(info.project.use);
  try {
    const teacherPage = await teacherContext.newPage();
    await signIn(teacherPage, teacher, "/portal/#/progression/alice/cours/dirigeables");
    await checkChapterView(teacherPage, "0 sur 2 · 0 %", [firstQuestion, secondQuestion]);
    const teacherApi = origin + "/api/progress/alice?course=dirigeables";
    expect((await (await teacherPage.request.get(teacherApi)).json()).courses[0].conceptChapters).toEqual(newer);
  } finally {
    await teacherContext.close();
  }

  await send(["undo"], overviewPath, 8);
  const reverted = await readChapters();
  expect(reverted[1].concepts[0]).toMatchObject({ mastered: 1, total: 2, difficulties: [secondQuestion] });
  expect(reverted[2]).toEqual(newer[2]);
  await page.reload();
  await expect(page.getByRole("button", { name: "Filtrer la progression" })).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("heading", { name: introTitle })).toBeVisible();
  await expect(page.locator(".portal-concept-chapter")).toHaveCount(0);
});

test("le premier résultat de maîtrise présente le score horodaté dans le bilan", async ({ page, browser }, info) => {
  await signIn(page, student, deckPath);
  await page.getByRole("button", { name: "Non", exact: true }).click();
  await rate(page, "J’ai trouvé");
  await rate(page, "J’ai trouvé");
  await expect(page.getByText("🎉 Paquet maîtrisé en 1 séance !", { exact: true })).toBeVisible();
  await expect(page.getByText("📖 Révisions depuis la maîtrise : aucune", { exact: true })).toBeVisible();

  const completedAt = Date.parse("2026-11-29T12:29:00Z");
  const database = new DatabaseSync(join(dataDir, "progress", "progress.sqlite3"));
  try {
    database.prepare("UPDATE deck_progress SET state = json_set(state, '$.lastSession.completedAt', ?)").run(completedAt);
  } finally {
    database.close();
  }

  const context = await browser.newContext({ ...info.project.use, timezoneId: "Europe/Brussels" });
  try {
    const learner = await context.newPage();
    await signIn(learner, student, "/portal/#/progression/cours/dirigeables");
    const deck = learner.locator(".portal-item").filter({ has: learner.getByRole("heading", { name: deckTitle }) });
    await expect(deck.locator(":scope > p")).toHaveText([
      "💪 2 cartes maîtrisées sur 2 • 100 %",
      "🎉 Paquet maîtrisé en 1 séance !",
      "📖 Révisions depuis la maîtrise : aucune",
      "📅 Dernière séance : 2 sur 2 · 29 nov. 2026 à 13 h 29",
    ]);
    await expect(deck.locator("[aria-hidden=true]")).toHaveText(["💪", "🎉", "📖", "📅"]);
    await expect(deck.locator("time")).toHaveAttribute("datetime", "2026-11-29T12:29:00.000Z");
    expect(await learner.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(learner.viewportSize()!.width);
    if (info.project.use.isMobile) await deck.screenshot({ path: info.outputPath("bilan-mobile.png") });
  } finally {
    await context.close();
  }
});

test("l’accueil retrouve la séance interrompue et le bilan du chapitre", async ({ page }) => {
  await signIn(page, student, deckPath);
  await command(page, "ordered", 0);
  await command(page, "known", 1);
  await page.goto(origin + "/portal/");
  const heading = page.getByRole("heading", { level: 1 });
  await expect(heading).toContainText("Salut " + learnerName);
  await expect(heading).toContainText("On révise quoi aujourd’hui ?");
  await expect(heading.locator("span.student-wave")).toHaveText("👋");
  await expect(heading.locator(".student-wave")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Progression récente", exact: true })).toBeVisible();
  const toggle = page.locator("aside #sidebar-toggle");
  const nav = page.locator("#student-nav");
  const before = await toggle.boundingBox();
  await toggle.click();
  expect(await toggle.boundingBox()).toEqual(before);
  if (await toggle.getAttribute("aria-expanded") === "true") await toggle.click();
  await expect(nav.getByRole("link", { name: "Mes cours" })).toBeVisible();
  await expect(nav.locator("a span").first()).toBeHidden();
  await expect(page.getByText("1 carte restante", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Reprendre", exact: true }).click();
  await expect(page.locator(".question-text")).toHaveText(secondQuestion);
  await nav.getByRole("link", { name: "Accueil" }).click();
  await page.locator(".student-recent-row").first().click();
  await expect(page.locator("#progress-deck-balises")).toBeInViewport();
  await nav.getByRole("link", { name: "Ma progression", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Ma progression", exact: true })).toHaveCSS("text-align", "center");
});

test("l’accueil professeur ouvre le bilan de son élève après une révision", async ({ page, browser }, info) => {
  await signIn(page, student, deckPath);
  await command(page, "ordered", 0);
  await command(page, "known", 1);
  const context = await browser.newContext(info.project.use);
  try {
    const prof = await context.newPage();
    await signIn(prof, teacher);
    const recent = prof.locator(".student-recent-row");
    await expect(recent).toHaveCount(1);
    await expect(recent).toContainText(learnerFullName);
    await expect(recent).toContainText("1 carte maîtrisée sur 2");
    await recent.click();
    await expect(prof.locator("#progress-deck-balises")).toBeInViewport();
    await expect(prof.locator("#student-nav [aria-current=page]")).toHaveAccessibleName("Mes élèves");
  } finally {
    await context.close();
  }
});
