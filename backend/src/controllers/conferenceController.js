const { z } = require("zod");
const prisma = require("../config/prisma");

// Dok F-007 (objava) nije gotov, javno se vide i odobrene konferencije.
// Kad objava proradi, ovdje ostaje samo "published".
const JAVNI_STATUSI = ["approved", "published"];

// Teme su u bazi spremljene kao jedan tekst pa ih rastavlja u listu
function razdvojiTeme(topics) {
  return (topics || "")
    .split(/[,;\n]/)
    .map((t) => t.trim())
    .filter(Boolean);
}

function konferencijaJson(k) {
  return {
    id: k.id,
    name: k.name,
    description: k.description,
    location: k.location,
    startDate: k.start_date,
    endDate: k.end_date,
    timezone: k.timezone,
    topics: razdvojiTeme(k.topics),
    submissionDeadline: k.submission_deadline,
    reviewDeadline: k.review_deadline,
    notificationDeadline: k.notification_deadline,
    finalDeadline: k.final_deadline,
    maxPages: k.max_pages,
  };
}

function ispravnaZona(zona) {
  if (zona !== "UTC" && !zona.includes("/")) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zona });
    return true;
  } catch {
    return false;
  }
}

const datum = z.iso.date("Datum mora biti u obliku GGGG-MM-DD.").nullable();

// strictObject odbija nepoznata polja, pa se status i chair_id ne mogu mijenjati ovom rutom
const izmjenaSchema = z.strictObject({
  name: z.string().trim().min(1, "Naziv je obavezan.").max(250).optional(),
  description: z.string().trim().max(10000).nullable().optional(),
  location: z.string().trim().max(250).nullable().optional(),
  startDate: datum.optional(),
  endDate: datum.optional(),
  timezone: z.string().max(64).refine(ispravnaZona, "Nepoznata vremenska zona.").optional(),
  maxPages: z.number().int().min(1).max(500).nullable().optional(),
  topics: z
    .array(
      z
        .string()
        .trim()
        .min(1, "Tema ne smije biti prazna.")
        .max(250)
        .regex(/^[^,;\r\n]+$/, "Naziv teme ne smije sadržavati zarez, točku-zarez ni novi red."),
    )
    .max(50)
    .refine(
      (teme) => new Set(teme.map((t) => t.toLowerCase())).size === teme.length,
      "Teme se ne smiju ponavljati.",
    )
    .optional(),
});

// GET /api/conferences
// konferencije kojima rok za predaju još nije istekao
exports.getOpenConferences = async (req, res) => {
  try {
    const konferencije = await prisma.conferences.findMany({
      where: {
        status: { in: JAVNI_STATUSI },
        OR: [{ submission_deadline: null }, { submission_deadline: { gt: new Date() } }],
      },
      orderBy: { id: "asc" },
    });

    res.json(konferencije.map(konferencijaJson));
  } catch (error) {
    console.error("Greška pri dohvatu konferencija:", error);
    res.status(500).json({ error: "Greška pri dohvatu konferencija." });
  }
};

// GET /api/conferences/:conferenceId  (javno)
exports.getConference = async (req, res) => {
  try {
    const id = Number(req.params.conferenceId);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ error: "Neispravan ID konferencije." });
    }
    const k = await prisma.conferences.findUnique({ where: { id } });
    if (!k || !JAVNI_STATUSI.includes(k.status)) {
      return res.status(404).json({ error: "Konferencija nije pronađena." });
    }
    res.json(konferencijaJson(k));
  } catch (error) {
    console.error("Greška pri dohvatu konferencije:", error);
    res.status(500).json({ error: "Greška pri dohvatu konferencije." });
  }
};

// GET /api/conferences/:conferenceId/manage  (predsjednik ili administrator, svi statusi)
exports.getConferenceForChair = async (req, res) => {
  try {
    const k = await prisma.conferences.findUnique({ where: { id: req.conferenceId } });
    if (!k) return res.status(404).json({ error: "Konferencija nije pronađena." });
    res.json({ ...konferencijaJson(k), status: k.status });
  } catch (error) {
    console.error("Greška pri dohvatu konferencije:", error);
    res.status(500).json({ error: "Greška pri dohvatu konferencije." });
  }
};

// PATCH /api/conferences/:conferenceId  (predsjednik ili administrator)
exports.updateConference = async (req, res) => {
  try {
    const provjera = izmjenaSchema.safeParse(req.body);
    if (!provjera.success) {
      return res.status(400).json({
        error: "Neispravni podaci.",
        details: provjera.error.issues.map((i) => ({
          field: i.path.join("."),
          message: i.message,
        })),
      });
    }
    const ulaz = provjera.data;

    const k = await prisma.conferences.findUnique({ where: { id: req.conferenceId } });
    if (!k) return res.status(404).json({ error: "Konferencija nije pronađena." });

    const podaci = {};
    if (ulaz.name !== undefined) podaci.name = ulaz.name;
    if (ulaz.description !== undefined) podaci.description = ulaz.description;
    if (ulaz.location !== undefined) podaci.location = ulaz.location;
    if (ulaz.timezone !== undefined) podaci.timezone = ulaz.timezone;
    if (ulaz.maxPages !== undefined) podaci.max_pages = ulaz.maxPages;
    if (ulaz.startDate !== undefined) {
      podaci.start_date = ulaz.startDate && new Date(ulaz.startDate);
    }
    if (ulaz.endDate !== undefined) podaci.end_date = ulaz.endDate && new Date(ulaz.endDate);

    const pocetak = podaci.start_date === undefined ? k.start_date : podaci.start_date;
    const kraj = podaci.end_date === undefined ? k.end_date : podaci.end_date;
    if (pocetak && kraj && pocetak > kraj) {
      return res.status(400).json({ error: "Datum završetka ne smije biti prije početka." });
    }

    if (ulaz.topics !== undefined) {
      // Tema koju koristi predani rad ne smije se ukloniti ni preimenovati
      const uklonjene = razdvojiTeme(k.topics).filter((t) => !ulaz.topics.includes(t));
      if (uklonjene.length) {
        const radovi = await prisma.papers.findMany({
          where: {
            conference_id: k.id,
            topic: { in: uklonjene },
            status: { notIn: ["draft", "withdrawn"] },
          },
          select: { topic: true },
          distinct: ["topic"],
        });
        if (radovi.length) {
          return res.status(409).json({
            error: "Neke teme već koriste predani radovi.",
            topics: radovi.map((r) => r.topic),
          });
        }
      }
      podaci.topics = ulaz.topics.join(", ");
    }

    const novo = await prisma.conferences.update({ where: { id: k.id }, data: podaci });
    res.json({ ...konferencijaJson(novo), status: novo.status });
  } catch (error) {
    console.error("Greška pri izmjeni konferencije:", error);
    res.status(500).json({ error: "Greška pri izmjeni konferencije." });
  }
};
