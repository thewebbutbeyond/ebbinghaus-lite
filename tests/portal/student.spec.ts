import { expect, test, type Locator, type Page } from "@playwright/test";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createDemoData, deckTitle, demoTitle, otherTitle, sheetFile, sheetTitle } from "../../server/demo.ts";
import { createPortalServer } from "../../server/http.ts";
import { STORAGE_KEY } from "../../src/storage.ts";

let root: string;
let dataDir: string;
let server: Server;
let origin: string;
let students: Awaited<ReturnType<typeof createDemoData>>;

test.beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ebbinghaus-browser-"));
  dataDir = join(root, "private");
  students = await createDemoData(dataDir);
  server = await createPortalServer({ dataDir, distDir: resolve("dist-portal") });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing local server address");
  origin = "http://127.0.0.1:" + address.port;
});

test.afterEach(async () => {
  if (server?.listening) await new Promise<void>((resolve, reject) =>
    server.close((error) => error ? reject(error) : resolve()));
  if (root) await rm(root, { recursive: true, force: true });
});

async function signIn(page: Page, index: number): Promise<void> {
  const { email, password } = students[index]!;
  await page.getByLabel("Nom d’utilisateur").fill(email);
  await page.getByLabel("Mot de passe").fill(password);
  await page.getByRole("button", { name: "Se connecter" }).click();
}

test("English sign-in opens only the assigned course", async ({ page }) => {
  await page.goto(origin + "/access?lang=en#login");
  await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Contact us" })).toHaveAttribute("href",
    (process.env.VITE_EBBINGHAUS_SITE_ORIGIN || "https://www.ebbinghaus.be") + "/contact?lang=en");
  await expect(page.locator('form button[type="submit"]')).toHaveCount(1);
  const { email, password } = students[0]!;
  await page.getByLabel("Username").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(origin + "/portal/");
  await expect(page.getByRole("heading", { name: /On révise quoi/ })).toBeVisible();
  await page.locator("#student-nav").getByRole("link", { name: "Mes cours", exact: true }).click();
  await expect(page.getByRole("link", { name: new RegExp(demoTitle) })).toBeVisible();
  await expect(page.getByText(otherTitle)).toHaveCount(0);
});

test("the brand opens sign-in or the dashboard according to the current session", async ({ page }) => {
  await page.goto(origin + "/access?lang=en");
  await page.getByRole("link", { name: /^ebbinghaus lite/ }).click();
  await expect(page).toHaveURL(origin + "/access?lang=en#login");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await page.goto(origin + "/access#login");
  await signIn(page, 0);
  await page.goto(origin + "/access#login");
  await expect(page).toHaveURL(origin + "/portal/");
  await page.locator("#student-nav").getByRole("link", { name: "Mes cours", exact: true }).click();
  await page.getByRole("link", { name: "Ouvrir — " + demoTitle }).click();
  await page.getByRole("link", { name: /^ebbinghaus lite/ }).click();
  await expect(page.getByRole("heading", { name: /On révise quoi/ })).toBeVisible();
  await page.locator("#portal-account > summary").click();
  await page.getByRole("button", { name: "Se déconnecter" }).click();
  await expect(page).toHaveURL(origin + "/access#login");
  await expect(page.getByRole("link", { name: "Nous contacter" })).toBeVisible();
});

async function position(locator: Locator): Promise<{ x: number; y: number; bottom: number }> {
  await expect(locator).toBeVisible();
  return locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.left + scrollX, y: rect.top + scrollY, bottom: rect.bottom + scrollY };
  });
}

test("public build is standalone and neither build embeds private materials", async () => {
  for (const build of ["dist", "dist-portal"]) {
    const files = await readdir(build, { recursive: true });
    expect(files).not.toContain("manifest.json");
    expect(files.some((file) => /\.(pdf|json)$/.test(file))).toBe(false);
    expect(files.includes(join("portal", "index.html"))).toBe(build === "dist-portal");
    for (const file of files.filter((name) => /\.(js|html|css)$/.test(name))) {
      const text = await readFile(join(build, file), "utf8");
      expect(text).not.toMatch(/passwordHash|Que signale la balise violette|alice@example\.test|Fiche de navigation aérienne/);
      if (build === "dist") expect(text).not.toMatch(/\/api\/session|\/api\/courses/);
    }
  }
});

test("student reviews a published deck and opens and downloads distinct multipage PDFs", async ({ page }) => {
  await page.goto(origin + "/portal/");
  const brand = page.getByRole("link", { name: /^ebbinghaus lite/ });
  const importer = page.getByText("Importer un paquet", { exact: true });
  const dashboardHeading = page.getByRole("heading", { name: "Mes cours" });
  const courseHeading = page.getByRole("heading", { name: demoTitle });
  const courseBack = page.locator("#portal-back").filter({ hasText: "Mes cours" });
  const deckBack = page.getByRole("link", { name: "Retour au cours", exact: true });
  const courseLink = page.getByRole("link", { name: "Ouvrir — " + demoTitle });
  const deckLink = page.getByRole("link", { name: "Ouvrir — " + deckTitle });
  await expect(brand).toHaveText("ebbinghaus lite");
  await expect(page).toHaveURL(origin + "/access#login");
  await expect(page.getByRole("heading", { name: "Se connecter" })).toBeVisible();
  await expect(importer).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Se déconnecter" })).toBeHidden();
  await signIn(page, 0);
  await page.locator("#student-nav").getByRole("link", { name: "Mes cours", exact: true }).click();
  await expect(dashboardHeading).toHaveCSS("text-align", "center");
  await expect(brand).toHaveText("ebbinghaus lite");
  await expect(importer).toHaveCount(0);
  await expect(courseBack).toHaveCount(0);
  await expect(page.getByText(demoTitle, { exact: true })).toHaveCSS("text-align", /^(start|left)$/);
  await expect(page.getByText(otherTitle, { exact: true })).toHaveCount(0);
  await expect(courseLink).toHaveText("");
  await expect(courseLink.locator("svg")).toBeVisible();
  await courseLink.click();
  await expect(courseHeading).toHaveCSS("text-align", /^(start|left)$/);
  await expect(importer).toHaveCount(0);
  const courseBackPosition = await position(courseBack);
  expect(courseBackPosition.y).toBeGreaterThanOrEqual((await position(page.getByRole("banner"))).bottom);
  expect(courseBackPosition.bottom).toBeLessThan((await position(courseHeading)).y);
  await courseBack.click();
  await expect(dashboardHeading).toBeVisible();
  await courseLink.click();
  await brand.click();
  await page.locator("#student-nav").getByRole("link", { name: "Mes cours", exact: true }).click();
  await expect(dashboardHeading).toBeVisible();
  await courseLink.click();
  await expect(deckLink).toHaveText("");
  await expect(deckLink.locator("svg")).toBeVisible();
  await deckLink.click();

  async function checkDeckNavigation(): Promise<void> {
    const backPosition = await position(deckBack);
    expect(backPosition).toEqual(courseBackPosition);
    expect(backPosition.bottom).toBeLessThan((await position(page.getByText(deckTitle, { exact: true }))).y);
    await expect(page.getByRole("button", { name: "Retour au cours" })).toHaveCount(0);
    await expect(importer).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  }
  await checkDeckNavigation();
  await page.getByRole("button", { name: "Non" }).click();
  await checkDeckNavigation();
  await page.getByRole("button", { name: /Révéler la réponse/ }).click();
  await checkDeckNavigation();
  await expect(page.getByText("Une aire d’amarrage libre.")).toBeVisible();
  await page.getByRole("button", { name: "À revoir" }).click();
  await expect(page.getByText("Quand vérifier le câble ?")).toBeVisible();
  await page.getByRole("button", { name: "Annuler" }).click();
  await expect(page.getByText("Une aire d’amarrage libre.")).toBeVisible();
  await page.getByRole("button", { name: "J’ai trouvé" }).click();
  await page.getByRole("button", { name: /Révéler la réponse/ }).click();
  await page.getByRole("button", { name: "J’ai trouvé" }).click();
  await expect(page.getByRole("heading", { name: "Paquet terminé" })).toBeVisible();
  await checkDeckNavigation();
  await deckBack.click();
  await expect(courseHeading).toBeVisible();

  const openSheet = page.getByRole("link", { name: "Ouvrir — " + sheetTitle });
  const sheetUrl = new URL((await openSheet.getAttribute("href"))!, origin).href;
  const opened = page.context().waitForEvent("response", { predicate: (response) => response.url() === sheetUrl });
  const popup = page.waitForEvent("popup");
  await openSheet.click();
  const [newTab, inline] = await Promise.all([popup, opened]);
  expect(inline.status()).toBe(200);
  expect(inline.headers()["content-disposition"]).toMatch(/^inline;/);
  await newTab.close();
  const downloadLink = page.getByRole("link", { name: "Télécharger — " + sheetTitle });
  await expect(downloadLink).toHaveText("Télécharger");
  await expect(downloadLink.locator("svg")).toBeVisible();
  const downloadEvent = page.waitForEvent("download");
  await downloadLink.click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toBe(sheetFile);
  const bytes = await readFile((await download.path())!);
  expect(bytes).toEqual(await readFile(join(dataDir, "supports", sheetFile)));
  expect(bytes.toString("ascii")).toMatch(/\/Count 2/);
  await expect(page.getByRole("heading", { name: demoTitle })).toBeVisible();

  const exercise = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Exercice 1" }) });
  for (const [label, filename] of [["Sujet", "Sujet 1.pdf"], ["Corrigé", "Corrigé 1.pdf"]]) {
    const href = await exercise.getByRole("link", { name: "Ouvrir — " + label }).getAttribute("href");
    expect(href).toBeTruthy();
    const response = await page.request.get(origin + href);
    expect(response.ok()).toBe(true);
    expect(await response.body()).toEqual(await readFile(join(dataDir, "supports", filename!)));
  }
  const workshop = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Atelier" }) });
  await expect(workshop.getByRole("link", { name: "Ouvrir — Sujet" })).toHaveCount(0);
  await expect(workshop.getByRole("link", { name: "Ouvrir — Corrigé" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});

test("standalone keeps its snapshot, private refresh hides the answer, and sign-out clears private card text", async ({ page }) => {
  await page.goto(origin + "/");
  await page.locator('input[type="file"]').setInputFiles({
    name: "local.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify([{ question: "Question locale", answer: "Réponse locale" }])),
  });
  await expect(page.getByRole("heading", { name: "local.json" })).toBeVisible();
  const standalone = await page.evaluate((key) => sessionStorage.getItem(key), STORAGE_KEY);
  expect(standalone).toContain("Question locale");

  await page.goto(origin + "/portal/");
  await signIn(page, 0);
  await page.locator("#student-nav").getByRole("link", { name: "Mes cours", exact: true }).click();
  await page.getByRole("link", { name: "Ouvrir — " + demoTitle }).click();
  await page.getByRole("link", { name: "Ouvrir — " + deckTitle }).click();
  const privateUrl = page.url();
  await page.getByRole("button", { name: "Non" }).click();
  await page.getByRole("button", { name: /Révéler la réponse/ }).click();
  await expect(page.getByText("Une aire d’amarrage libre.")).toBeVisible();
  const localState = await page.evaluate(() => ({
    session: { ...sessionStorage },
    local: { ...localStorage },
  }));
  expect(localState).toEqual({ session: { [STORAGE_KEY]: standalone }, local: {} });
  await page.reload();
  await expect(page.getByRole("button", { name: /Révéler la réponse/ })).toBeVisible();
  await expect(page.getByText("Une aire d’amarrage libre.")).toHaveCount(0);

  const sibling = await page.context().newPage();
  await sibling.goto(privateUrl);
  await expect(sibling.getByText("Que signale la balise violette ?")).toBeVisible();
  const menu = page.locator("#portal-account > summary");
  const logout = page.getByRole("button", { name: "Se déconnecter", exact: true });
  await expect(logout).toBeHidden();
  await page.getByRole("link", { name: /^ebbinghaus lite/ }).focus();
  await page.keyboard.press("Tab");
  await expect(menu).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(logout).toHaveAttribute("title", "Se déconnecter");
  await expect(logout.locator("svg")).toHaveCSS("stroke", "oklch(0.58 0.2 25)");
  await page.keyboard.press("Tab");
  await expect(logout).toBeFocused();
  await expect(logout).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("Enter");
  await expect(sibling.getByRole("heading", { name: "Se connecter" })).toBeVisible();
  await expect(sibling.getByText("Que signale la balise violette ?")).toHaveCount(0);
  await expect(sibling.locator("#portal-account-name")).toBeEmpty();
  await sibling.close();
  await expect(page.getByRole("heading", { name: "Se connecter" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Se connecter" })).toBeVisible();
  await page.goto(privateUrl);
  await expect(page.getByRole("heading", { name: "Se connecter" })).toBeVisible();
  await signIn(page, 1);
  await expect(page.getByRole("heading", { name: "Ressource indisponible" })).toBeVisible();
  await page.locator("#student-nav").getByRole("link", { name: "Mes cours", exact: true }).click();
  await page.getByRole("link", { name: "Ouvrir — " + otherTitle }).click();
  await expect(page.getByText("Aucune ressource publiée pour ce cours.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Flashcards" })).toHaveCount(0);
  await page.goto(origin + "/");
  await expect(page.getByRole("heading", { name: "local.json" })).toBeVisible();
});

test("l’en-tête aligne le logo sur la navigation et le profil reprend son carré", async ({ page, isMobile }) => {
  await page.goto(origin + "/portal/");
  await signIn(page, 0);
  const button = page.locator("#portal-account > summary");
  const menu = page.getByRole("navigation", { name: "Compte" });
  await expect(button).toBeVisible();
  const bounds = await button.boundingBox();
  const name = button.locator("#portal-account-name");
  const glyph = button.locator("svg");
  const nameBox = await name.boundingBox();
  const glyphBox = await glyph.boundingBox();
  expect(bounds!.width).toBeGreaterThan(44);
  expect(nameBox!.x).toBeCloseTo(bounds!.x, 0);
  expect(nameBox!.x + nameBox!.width).toBeLessThan(glyphBox!.x);
  expect(glyphBox!.x + glyphBox!.width).toBeLessThan(bounds!.x + bounds!.width);
  expect(bounds?.height).toBe(44);
  await expect(button).toHaveCSS("border-top-width", "0px");
  for (const id of ["portal-brand-icon", "portal-account-icon"]) {
    const square = page.locator("#" + id);
    await expect(square).toHaveCSS("width", "32px");
    await expect(square).toHaveCSS("height", "32px");
    await expect(square.locator("svg")).toHaveCSS("width", "16px");
    await expect(square.locator("svg")).toHaveCSS("height", "16px");
  }
  const toggle = page.locator("#sidebar-toggle");
  for (let i = 0; i < 2; i++) {
    const logo = (await page.locator("#portal-brand-icon").boundingBox())!;
    const portrait = (await page.locator("#portal-account-icon").boundingBox())!;
    expect(logo.y).toBeCloseTo(portrait.y, 0);
    expect(logo.x).toBeCloseTo(page.viewportSize()!.width - portrait.x - portrait.width, 0);
    const railIcons = page.locator("#student-sidebar svg");
    await expect(railIcons).toHaveCount(4);
    for (const railIcon of await railIcons.all()) {
      const box = (await railIcon.boundingBox())!;
      expect(box.x + box.width / 2).toBeCloseTo(logo.x + logo.width / 2, 0);
    }
    await toggle.click();
  }
  await name.click();
  await expect(menu).toBeVisible();
  const title = page.getByRole("heading", { name: /On révise quoi/ });
  const outside = { position: { x: 4, y: 4 } };
  if (isMobile) await title.tap(outside);
  else await title.click(outside);
  await expect(menu).toBeHidden();
  await glyph.click();
  await expect(menu.getByRole("button", { name: "Se déconnecter" })).toBeVisible();
  await glyph.click();
  await page.locator("#student-nav").getByRole("link", { name: "Ma progression" }).click();
  await expect(page.getByRole("heading", { name: "Ma progression" })).toBeVisible();
});

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`les attentes du portail suivent la requête et le mouvement préféré (${reducedMotion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    const status = page.locator("#portal-status");
    const image = page.locator(".portal-wait svg");

    async function holdSession(method: string) {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      await page.route("**/api/session", async route => {
        if (route.request().method() === method) await gate;
        await route.fallback();
      }, { times: 1 });
      return release;
    }

    async function checkWait(label: string) {
      await expect(status).toHaveAttribute("role", "status");
      await expect(status).toHaveText(label);
      await expect(status).toHaveCSS("clip-path", "inset(50%)");
      await expect(image).toBeVisible();
      await expect(image.locator("..")).toHaveAttribute("aria-hidden", "true");
      const [iconBox, viewBox] = await Promise.all([image.boundingBox(), page.locator("#portal-view").boundingBox()]);
      expect(iconBox!.x + iconBox!.width / 2).toBeCloseTo(viewBox!.x + viewBox!.width / 2, 0);
      const firstFrame = await image.screenshot();
      if (reducedMotion === "reduce") {
        await expect(image.locator("circle")).toBeVisible();
        await expect(image.locator("path")).toBeHidden();
        await page.waitForTimeout(900);
        expect(await image.screenshot()).toEqual(firstFrame);
      } else {
        await expect(image.locator("circle")).toBeHidden();
        await expect(image.locator("path")).toBeVisible();
        await expect.poll(async () => (await image.screenshot()).equals(firstFrame)).toBe(false);
      }
    }

    const resumeLoad = await holdSession("GET");
    try {
      await page.goto(origin + "/access#login");
      await checkWait("Chargement…");
    } finally {
      resumeLoad();
    }
    await expect(page.getByRole("heading", { name: "Se connecter" })).toBeVisible();
    await expect(image).toHaveCount(0);
    await expect(status).toBeEmpty();
    await signIn(page, 0);
    await expect(page.getByRole("heading", { name: /On révise quoi/ })).toBeVisible();

    const resumeLogout = await holdSession("DELETE");
    try {
      await page.locator("#portal-account > summary").click();
      await page.getByRole("button", { name: "Se déconnecter" }).click();
      await checkWait("Déconnexion…");
    } finally {
      resumeLogout();
    }
    await expect(page.getByRole("heading", { name: "Se connecter" })).toBeVisible();
    await expect(image).toHaveCount(0);
    await expect(status).toBeEmpty();
  });
}
