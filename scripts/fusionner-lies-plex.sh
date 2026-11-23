# Plex : réunit les fiches « LIES » de DJ Dagger en une seule, celle qui a la pochette et l'année.
# (Plex ne déplace pas un morceau déjà classé quand ses tags changent : il faut fusionner les fiches.)
# Lancement : docker exec music-automation bash /app/scripts/fusionner-lies-plex.sh
cd "${APP:-/app}" && node -e '
const axios = require("axios");
const config = require("./src/config"); const profiles = require("./src/libraryProfiles"); const mediaServer = require("./src/mediaServer");
(async () => {
  const p = profiles.current();
  if (mediaServer.serverOf(p) !== "plex") return console.log("Le profil actuel n est pas sur Plex.");
  const base = String(config.PLEX_URL).replace(/\/+$/, ""); const T = config.PLEX_TOKEN;
  const q = (method, url, params = {}) => axios.request({ method, url: base + url, params: { "X-Plex-Token": T, ...params }, headers: { Accept: "application/json" }, timeout: 60000 }).then((r) => (r.data && r.data.MediaContainer) || {});
  const n = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const list = async () => ((await q("get", `/library/sections/${p.sectionId}/all`, { type: 9, title: "lies" })).Metadata || [])
    .filter((m) => n(m.parentTitle).includes("dagger") && n(m.title) === "lies");
  const show = async (f) => {
    const kids = (await q("get", `/library/metadata/${f.ratingKey}/children`)).Metadata || [];
    console.log(`  fiche #${f.ratingKey} « ${f.title} » ${f.year || "sans année"}, ${f.thumb ? "avec" : "sans"} pochette : ${kids.map((k) => k.title).join(", ") || "aucun morceau"}`);
  };
  const fiches = await list();
  console.log(`${fiches.length} fiche(s) « LIES » de DJ Dagger dans Plex :`);
  for (const f of fiches) await show(f);
  if (fiches.length < 2) return console.log("Rien à fusionner.");
  const score = (f) => (f.thumb ? 2 : 0) + (f.year ? 1 : 0);
  fiches.sort((a, b) => score(b) - score(a) || Number(b.leafCount) - Number(a.leafCount));
  const [target, ...rest] = fiches;
  await q("put", `/library/metadata/${target.ratingKey}/merge`, { ids: rest.map((f) => f.ratingKey).join(",") });
  console.log(`Fusionnées dans la fiche #${target.ratingKey}. Résultat :`);
  for (const f of await list()) await show(f);
})().catch((e) => console.log("Erreur Plex :", e.response ? e.response.status : e.message));
'
