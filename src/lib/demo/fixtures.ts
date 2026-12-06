/**
 * Fictional demo dataset (D6). Lazy-loaded by `DemoBackend` the first time a
 * demo page asks for data, so normal app starts never download this chunk.
 *
 * Everything here is made up: "Demo College", fictive students/teachers,
 * `.example` e-mail addresses. Dates are generated relative to today so the
 * demo never looks stale. The raw response shapes mirror what the real Magister
 * API/web tier expects, so the actual Tier-B parsers and sanitizers run on it.
 */
import type {
  Absence,
  Account,
  Assignment,
  AssignmentVersion,
  CalendarEvent,
  Contact,
  Grade,
  Message,
  MessagesFolder,
  Schoolyear,
} from "../types.ts";

export const DEMO_SCHOOL_NAME = "Demo College";
export const DEMO_CLASS_NAME = "havo 4B";
export const DEMO_PERSON_ID = 9001;
/** Grades deliberately left face-down so a visitor can open a pack. */
export const DEMO_UNOPENED_GRADE_IDS = [1007, 1014, 1016];

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const iso = (d: Date) => d.toISOString();
const daysAgo = (days: number, hour = 9, minute = 0): Date => {
  const d = new Date();
  d.setDate(d.getDate() - days);
  d.setHours(hour, minute, 0, 0);
  return d;
};
const at = (base: Date, dayOffset: number, hour: number, minute: number) =>
  new Date(
    base.getFullYear(),
    base.getMonth(),
    base.getDate() + dayOffset,
    hour,
    minute,
    0,
    0,
  );

/** Monday of the current week, 00:00 local. */
function thisMonday(now = new Date()): Date {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const day = (d.getDay() + 6) % 7; // Monday = 0
  d.setDate(d.getDate() - day);
  return d;
}

export interface DemoData {
  account: Account;
  events: CalendarEvent[];
  absences: Absence[];
  schoolyear: Schoolyear;
  grades: Grade[];
  folders: MessagesFolder[];
  messages: Message[];
  assignments: Assignment[];
  versions: AssignmentVersion[];
  contacts: Contact[];
  profile: Record<string, unknown>;
  addresses: Record<string, unknown>;
  career: Record<string, unknown>;
  authorization: Record<string, unknown>;
  answers: Record<string, unknown>;
}

interface Subject {
  id: number;
  code: string;
  name: string;
  teacher: string;
  room: string;
}

const SUBJECTS: Subject[] = [
  {
    id: 11,
    code: "WI",
    name: "Wiskunde B",
    teacher: "M. de Wit",
    room: "B2.14",
  },
  {
    id: 12,
    code: "NE",
    name: "Nederlands",
    teacher: "R. Jansen",
    room: "A1.06",
  },
  { id: 13, code: "EN", name: "Engels", teacher: "E. Visser", room: "A1.08" },
  { id: 14, code: "FA", name: "Frans", teacher: "C. Dubois", room: "A2.03" },
  { id: 15, code: "NA", name: "Natuurkunde", teacher: "T. Bos", room: "P0.11" },
  { id: 16, code: "SK", name: "Scheikunde", teacher: "N. Smit", room: "P0.09" },
  {
    id: 17,
    code: "BI",
    name: "Biologie",
    teacher: "S. de Groot",
    room: "B1.02",
  },
  {
    id: 18,
    code: "GS",
    name: "Geschiedenis",
    teacher: "J. Bakker",
    room: "A2.11",
  },
  {
    id: 19,
    code: "AK",
    name: "Aardrijkskunde",
    teacher: "L. Meijer",
    room: "A2.12",
  },
  { id: 20, code: "EC", name: "Economie", teacher: "D. Mulder", room: "B1.07" },
  {
    id: 21,
    code: "KU",
    name: "Kunst",
    teacher: "F. van Leeuwen",
    room: "K0.04",
  },
  {
    id: 22,
    code: "IN",
    name: "Informatica",
    teacher: "K. Hendriks",
    room: "C1.01",
  },
];

const subject = (code: string): Subject =>
  SUBJECTS.find((s) => s.code === code) ?? SUBJECTS[0];

function person(id: number, name: string) {
  const parts = name.replace(/[()]/g, "").trim().split(/\s+/);
  return {
    Id: id,
    Naam: name,
    Docentcode: parts[parts.length - 1].slice(0, 3).toUpperCase(),
  };
}

function subjectRef(s: Subject) {
  return {
    Id: s.id,
    Afkorting: s.code,
    Omschrijving: s.name,
    Volgnr: s.id - 10,
  };
}

function gradeColumn(id: number, name: string, description: string) {
  return {
    Id: id,
    KolomNaam: name,
    KolomNummer: String(id),
    KolomVolgNummer: String(id),
    KolomKop: name,
    KolomOmschrijving: description,
    KolomSoort: 1,
    IsHerkansingKolom: false,
    IsDocentKolom: false,
    HeeftOnderliggendeKolommen: false,
    IsPTAKolom: false,
  };
}

function makeGrade(
  id: number,
  subjectCode: string,
  value: string,
  columnId: number,
  columnName: string,
  description: string,
  days: number,
  weight: number,
): Grade {
  const s = subject(subjectCode);
  const passed = value.includes(",")
    ? Number(value.replace(",", ".")) >= 5.5
    : true;
  return {
    CijferId: id,
    CijferStr: value,
    IsVoldoende: passed,
    IngevoerdDoor: s.teacher,
    DatumIngevoerd: iso(daysAgo(days, 16)),
    Weging: weight,
    Inhalen: false,
    Vrijstelling: false,
    TeltMee: true,
    CijferKolom: gradeColumn(columnId, columnName, description),
    CijferKolomIdEloOpdracht: null,
    Docent: `${s.teacher} (${s.code})`,
    VakOntheffing: false,
    VakVrijstelling: false,
    CijferPeriode: {
      Id: 2,
      Naam: "Periode 2",
      VolgNummer: 2,
      Start: iso(thisMonday()),
      Einde: iso(at(thisMonday(), 60, 17, 0)),
    },
    Vak: subjectRef(s),
    description,
    test_date: null,
    extra_weight: null,
    hiddenSince: null,
  };
}

function buildGrades(): Grade[] {
  return [
    makeGrade(1001, "WI", "5,4", 201, "SO H2", "SO hoofdstuk 2", 45, 1),
    makeGrade(
      1002,
      "WI",
      "6,1",
      202,
      "Proefwerk H3",
      "Proefwerk hoofdstuk 3",
      32,
      2,
    ),
    makeGrade(
      1003,
      "WI",
      "7,0",
      203,
      "PO Grafieken",
      "Praktische opdracht grafieken",
      21,
      1,
    ),
    makeGrade(
      1004,
      "WI",
      "8,4",
      204,
      "Proefwerk H4",
      "Proefwerk hoofdstuk 4",
      8,
      3,
    ),
    makeGrade(
      1005,
      "NE",
      "7,1",
      205,
      "Boekverslag",
      "Boekverslag 'De Belofte'",
      17,
      2,
    ),
    makeGrade(
      1006,
      "EN",
      "9,0",
      206,
      "Luistertoets",
      "Luistertoets unit 4",
      12,
      1,
    ),
    makeGrade(
      1007,
      "IN",
      "9,8",
      207,
      "Project website",
      "Website over duurzaamheid",
      4,
      2,
    ),
    makeGrade(1008, "FA", "6,0", 208, "Vocabulaire", "Woordjes unit 3", 27, 1),
    makeGrade(
      1010,
      "SK",
      "8,2",
      210,
      "Practicum",
      "Practicum zuren en basen",
      11,
      1,
    ),
    makeGrade(
      1011,
      "BI",
      "7,8",
      211,
      "Toets evolutie",
      "Toets evolutie en erfelijkheid",
      15,
      2,
    ),
    makeGrade(
      1012,
      "GS",
      "8,6",
      212,
      "Werkstuk",
      "Werkstuk Koude Oorlog",
      6,
      2,
    ),
    makeGrade(1013, "AK", "6,8", 213, "Kaarttoets", "Topografie Europa", 24, 1),
    makeGrade(
      1014,
      "NA",
      "4,4",
      214,
      "Proefwerk H2",
      "Proefwerk krachten",
      9,
      2,
    ),
    makeGrade(
      1015,
      "EC",
      "7,3",
      215,
      "Toets H1",
      "Toets economie hoofdstuk 1",
      19,
      1,
    ),
    makeGrade(
      1016,
      "KU",
      "V",
      216,
      "Werkstuk",
      "Werkstuk beeldende vorming",
      13,
      0,
    ),
  ];
}

function buildSchoolyear(now = new Date()): Schoolyear {
  const start =
    now.getMonth() + 1 >= 8 ? now.getFullYear() : now.getFullYear() - 1;
  return {
    id: 4242,
    studie: {
      id: 11,
      code: DEMO_CLASS_NAME.toUpperCase(),
      omschrijving: "Havo",
    },
    groep: { id: 12, code: "H4B", omschrijving: DEMO_CLASS_NAME },
    lesperiode: { code: `${start}-${start + 1}` },
    profielen: [],
    persoonlijke_mentor: {
      voorletters: "R.",
      tussenvoegsel: null,
      achternaam: "Jansen",
    },
    begin: `${start}-08-25`,
    einde: `${start + 1}-07-10`,
    is_zitten_blijver: false,
    indicatie: null,
    opleiding_code: { code: 2, omschrijving: "Havo" },
    is_hoofd_aanmelding: true,
  };
}

interface LessonSpec {
  day: number; // 0 = Monday
  hour: number;
  minute: number;
  duration: number;
  code: string;
}

const WEEK: LessonSpec[] = [
  { day: 0, hour: 8, minute: 30, duration: 50, code: "WI" },
  { day: 0, hour: 9, minute: 25, duration: 50, code: "NE" },
  { day: 0, hour: 10, minute: 30, duration: 50, code: "EN" },
  { day: 0, hour: 11, minute: 25, duration: 50, code: "FA" },
  { day: 0, hour: 13, minute: 0, duration: 50, code: "BI" },
  { day: 1, hour: 8, minute: 30, duration: 50, code: "NA" },
  { day: 1, hour: 9, minute: 25, duration: 50, code: "SK" },
  { day: 1, hour: 10, minute: 30, duration: 50, code: "WI" },
  { day: 1, hour: 11, minute: 25, duration: 50, code: "GS" },
  { day: 1, hour: 13, minute: 0, duration: 100, code: "KU" },
  { day: 2, hour: 8, minute: 30, duration: 50, code: "EN" },
  { day: 2, hour: 9, minute: 25, duration: 50, code: "AK" },
  { day: 2, hour: 10, minute: 30, duration: 50, code: "IN" },
  { day: 2, hour: 11, minute: 25, duration: 50, code: "EC" },
  { day: 2, hour: 13, minute: 0, duration: 50, code: "NE" },
  { day: 3, hour: 8, minute: 30, duration: 50, code: "FA" },
  { day: 3, hour: 9, minute: 25, duration: 50, code: "WI" },
  { day: 3, hour: 10, minute: 30, duration: 50, code: "BI" },
  { day: 3, hour: 11, minute: 25, duration: 50, code: "SK" },
  { day: 3, hour: 13, minute: 0, duration: 50, code: "GS" },
  { day: 4, hour: 8, minute: 30, duration: 50, code: "EC" },
  { day: 4, hour: 9, minute: 25, duration: 50, code: "AK" },
  { day: 4, hour: 10, minute: 30, duration: 100, code: "IN" },
  { day: 4, hour: 13, minute: 0, duration: 50, code: "EN" },
];

function buildEvents(): CalendarEvent[] {
  const monday = thisMonday();
  const events: CalendarEvent[] = [];
  let id = 5000;
  for (let week = 0; week < 2; week++) {
    for (const spec of WEEK) {
      const start = at(monday, week * 7 + spec.day, spec.hour, spec.minute);
      const end = new Date(start.getTime() + spec.duration * 60_000);
      const s = subject(spec.code);
      const cancelled =
        week === 0 && spec.day === 1 && spec.code === "SK" && spec.hour === 9;
      const test =
        week === 0 && spec.day === 2 && spec.code === "AK" && spec.hour === 9;
      const homework =
        week === 0 && spec.day === 0 && spec.code === "FA" && spec.hour === 11;
      const note =
        week === 1 && spec.day === 3 && spec.code === "BI" && spec.hour === 10;
      id += 1;
      const inhoud = cancelled
        ? "<p>Deze les vervalt: mevrouw Smit is ziek.</p>"
        : homework
          ? "<p>Leer de woordjes van <strong>unit 3</strong> (blz. 48-51).</p><p>Bon courage !</p>"
          : note
            ? "<p>Neem je fotoboek mee voor de determinatie-opdracht.</p>"
            : test
              ? "<p>Topografie: hoofdsteden en rivieren van Europa.</p>"
              : null;
      events.push({
        Id: id,
        Start: iso(start),
        Einde: iso(end),
        LesuurVan: Math.floor(
          (spec.hour - 8) * 2 + (spec.minute >= 30 ? 1 : 0),
        ),
        LesuurTotMet:
          Math.floor((spec.hour - 8) * 2 + (spec.minute >= 30 ? 1 : 0)) + 1,
        DuurtHeleDag: false,
        Omschrijving: cancelled ? "Scheikunde (vervallen)" : s.name,
        Lokatie: s.room,
        Status: cancelled ? 4 : 1,
        Type: 13,
        Subtype: 0,
        IsOnlineDeelname: null,
        WeergaveType: 1,
        Inhoud: inhoud,
        InfoType: cancelled ? 0 : homework ? 1 : test ? 2 : 0,
        Aantekening: null,
        Opmerking: null,
        Afgerond: false,
        HerhaalStatus: 0,
        Vakken: [{ Id: s.id, Naam: s.name }],
        Docenten: [person(4000 + s.id, s.teacher)],
        Lokalen: [{ Naam: s.room }],
        OpdrachtId: null,
        HeeftBijlagen: false,
        Bijlagen: null,
        Links: [
          {
            Rel: "Self",
            Href: `/api/personen/${DEMO_PERSON_ID}/afspraken/${id}`,
          },
        ],
        Afwezigheid: null,
        self_url: `personen/${DEMO_PERSON_ID}/afspraken/${id}`,
        merged_absence: null,
      });
    }
  }
  return events;
}

function buildAbsences(events: CalendarEvent[]): Absence[] {
  const past = events.find(
    (e) => e.Status !== 4 && new Date(e.Start) < new Date(),
  );
  const out: Absence[] = [
    {
      Id: 7001,
      Start: iso(daysAgo(6, 8, 30)),
      Eind: iso(daysAgo(6, 14, 0)),
      Lesuur: null,
      Geoorloofd: false,
      AfspraakId: null,
      Omschrijving: "Ziek gemeld",
      Verantwoordingtype: 2,
      Code: "Z",
      Afspraak: null,
    },
    {
      Id: 7002,
      Start: past ? past.Start : iso(daysAgo(2, 10, 30)),
      Eind: past ? past.Einde : iso(daysAgo(2, 11, 20)),
      Lesuur: 2,
      Geoorloofd: true,
      AfspraakId: past?.Id ?? null,
      Omschrijving: "Tandarts",
      Verantwoordingtype: 1,
      Code: "G",
      Afspraak: past ? ({ Id: past.Id } as CalendarEvent) : null,
    },
  ];
  return out;
}

function buildFolders(): MessagesFolder[] {
  return [
    {
      aantalOngelezen: 2,
      id: 1,
      bovenliggendeId: 0,
      naam: "Postvak IN",
      links: { berichten: { href: "/api/berichten/mappen/1/berichten" } },
    },
    {
      aantalOngelezen: 0,
      id: 2,
      bovenliggendeId: 0,
      naam: "Verzonden",
      links: { berichten: { href: "/api/berichten/mappen/2/berichten" } },
    },
    {
      aantalOngelezen: 0,
      id: 3,
      bovenliggendeId: 0,
      naam: "Prullenbak",
      links: { berichten: { href: "/api/berichten/mappen/3/berichten" } },
    },
  ];
}

function messageLinks(id: number) {
  return {
    self: { href: `/api/berichten/berichten/${id}` },
    map: { href: "/api/berichten/mappen/1" },
    bijlagen: null,
  };
}

function buildMessages(): Message[] {
  const base = {
    mapId: 1,
    heeftPrioriteit: false,
    heeftBijlagen: false,
    doorgestuurdOp: null,
    beantwoordOp: null,
    ontvangers: null,
    kopieOntvangers: null,
    blindeKopieOntvangers: null,
  };
  return [
    {
      ...base,
      id: 8101,
      onderwerp: "Welkom in de demo van Friday",
      afzender: { id: 9001, naam: "Friday Demo" },
      isGelezen: false,
      verzondenOp: iso(daysAgo(0, 8, 15)),
      links: messageLinks(8101),
      inhoud:
        "<p onclick=\"alert('demo')\">Hoi Noa! Dit is een <strong>fictief</strong> bericht.</p>" +
        "<p>De demo laat zien hoe Friday werkt, maar slaat niets op en stuurt niets naar buiten.</p>" +
        "<ul><li>Cijfers als kaarten</li><li>Je rooster delen met vrienden</li><li>Wrapped en XP</li></ul>" +
        "<script>alert('demo')</script>" +
        "<p>Veel plezier!</p>",
    },
    {
      ...base,
      id: 8102,
      onderwerp: "Toets aardrijkskunde verplaatst",
      afzender: { id: 4001, naam: "L. Meijer (MEI)" },
      isGelezen: false,
      heeftPrioriteit: true,
      verzondenOp: iso(daysAgo(1, 15, 42)),
      links: messageLinks(8102),
      inhoud:
        "<p>De topografie-toets van woensdag gaat door in lokaal A2.12.</p>" +
        "<p>Neem je atlas mee. <em>Dit is voorbeelddata.</em></p>",
    },
    {
      ...base,
      id: 8103,
      onderwerp: "Boekverslag Nederlands",
      afzender: { id: 4002, naam: "R. Jansen (JAN)" },
      isGelezen: true,
      verzondenOp: iso(daysAgo(3, 11, 5)),
      links: messageLinks(8103),
      inhoud:
        "<p>Je boekverslag is binnen. Ik geef je feedback tijdens de les van donderdag.</p>",
    },
    {
      ...base,
      id: 8104,
      onderwerp: "Schoolfeest vrijdag",
      afzender: { id: 9002, naam: "Demo College" },
      isGelezen: true,
      verzondenOp: iso(daysAgo(4, 9, 0)),
      links: messageLinks(8104),
      inhoud:
        "<p>Vrijdag is er een schoolfeest in de aula. Kaartjes kosten 3 munten.</p>",
    },
    {
      ...base,
      id: 8105,
      onderwerp: "Vraag over het practicum",
      afzender: { id: 9003, naam: "Saar de Vries" },
      isGelezen: true,
      verzondenOp: iso(daysAgo(5, 19, 20)),
      links: messageLinks(8105),
      inhoud:
        "<p>Heb jij de resultaten van het scheikunde-practicum al? Ik snap stap 4 niet.</p>",
    },
  ];
}

function buildAssignments(): {
  assignments: Assignment[];
  versions: AssignmentVersion[];
} {
  const subjects = [
    "Wiskunde B",
    "Nederlands",
    "Engels",
    "Biologie",
    "Geschiedenis",
  ];
  const rows: Array<{
    id: number;
    vak: string;
    titel: string;
    due: number;
    submitted: boolean;
    graded: boolean;
    closed: boolean;
    omschrijving: string;
  }> = [
    {
      id: 6101,
      vak: subjects[0],
      titel: "Opdracht 4.3: formules herleiden",
      due: 2,
      submitted: false,
      graded: false,
      closed: false,
      omschrijving:
        "<p>Maak opdracht 4.3 en lever je uitwerking als foto in.</p>",
    },
    {
      id: 6102,
      vak: subjects[1],
      titel: "Boekverslag 'De Belofte'",
      due: 5,
      submitted: false,
      graded: false,
      closed: false,
      omschrijving:
        "<p>Schrijf een boekverslag van 600 woorden over <em>De Belofte</em>.</p>",
    },
    {
      id: 6103,
      vak: subjects[2],
      titel: "Essay: my future city",
      due: -2,
      submitted: true,
      graded: false,
      closed: false,
      omschrijving: "<p>Write a 250-word essay about your future city.</p>",
    },
    {
      id: 6104,
      vak: subjects[3],
      titel: "Practicumverslag evolutie",
      due: -8,
      submitted: true,
      graded: true,
      closed: true,
      omschrijving:
        "<p>Lever je practicumverslag in met grafiek en conclusie.</p>",
    },
    {
      id: 6105,
      vak: subjects[4],
      titel: "Werkstuk Koude Oorlog",
      due: -4,
      submitted: false,
      graded: false,
      closed: false,
      omschrijving:
        "<p>Kies een gebeurtenis uit de Koude Oorlog en schrijf er 400 woorden over.</p>",
    },
  ];
  const assignments: Assignment[] = [];
  const versions: AssignmentVersion[] = [];
  for (const row of rows) {
    const due = daysAgo(-row.due, 23, 59);
    const versionId = row.id + 100;
    const version: AssignmentVersion = {
      Id: versionId,
      Vak: row.vak,
      Status: row.graded ? 3 : row.submitted ? 2 : 1,
      OpdrachtId: row.id,
      LeerlingOpmerking: row.submitted
        ? "<p>Bijgevoegd mijn uitwerking. Klopt dit zo?</p>"
        : null,
      DocentOpmerking: row.graded
        ? "<p>Goed werk! Let volgende keer op de bronvermelding.</p>"
        : null,
      InleverenVoor: iso(due),
      IngeleverdOp: row.submitted ? iso(daysAgo(2, 20, 10)) : null,
      GestartOp: iso(daysAgo(10, 16, 0)),
      Beoordeling: row.graded ? "8,2" : null,
      BeoordeeldOp: row.graded ? iso(daysAgo(3, 10, 0)) : null,
      VersieNummer: 1,
      IsTeLaat: false,
      Omschrijving: row.omschrijving,
      Links: [
        {
          Rel: "Self",
          Href: `/api/personen/${DEMO_PERSON_ID}/opdrachten/${row.id}/versies/${versionId}`,
        },
      ],
      LeerlingBijlagen: null,
      FeedbackBijlagen: null,
    };
    versions.push(version);
    assignments.push({
      Id: row.id,
      Links: [
        {
          Rel: "Self",
          Href: `/api/personen/${DEMO_PERSON_ID}/opdrachten/${row.id}`,
        },
      ],
      Titel: row.titel,
      Vak: row.vak,
      InleverenVoor: iso(due),
      IngeleverdOp: row.submitted ? iso(daysAgo(2, 20, 10)) : null,
      StatusLaatsteOpdrachtVersie: version.Status ?? 1,
      LaatsteOpdrachtVersienummer: 1,
      Docenten: [person(4100 + row.id, "M. de Wit")],
      Omschrijving: row.omschrijving,
      Beoordeling: row.graded ? "8,2" : null,
      BeoordeeldOp: row.graded ? iso(daysAgo(3, 10, 0)) : null,
      OpnieuwInleveren: false,
      Afgesloten: row.closed,
      IsTeLaat: false,
      MagInleveren: !row.submitted && !row.closed,
      Bijlagen: null,
      VersieNavigatieItems: [version],
    });
  }
  return { assignments, versions };
}

function buildContacts(): Contact[] {
  return [
    {
      id: 4001,
      voorletters: "L.",
      roepnaam: "Lars",
      tussenvoegsel: null,
      achternaam: "Meijer",
      code: null,
      klas: null,
      type: "docent",
    },
    {
      id: 4002,
      voorletters: "R.",
      roepnaam: "Rosa",
      tussenvoegsel: null,
      achternaam: "Jansen",
      code: null,
      klas: null,
      type: "docent",
    },
    {
      id: 4003,
      voorletters: "M.",
      roepnaam: "Milan",
      tussenvoegsel: null,
      achternaam: "Bakker",
      code: null,
      klas: "H4B",
      type: "leerling",
    },
    {
      id: 4004,
      voorletters: "S.",
      roepnaam: "Saar",
      tussenvoegsel: "de",
      achternaam: "Vries",
      code: null,
      klas: "H4B",
      type: "leerling",
    },
    {
      id: 4005,
      voorletters: "Y.",
      roepnaam: "Yara",
      tussenvoegsel: null,
      achternaam: "Özdemir",
      code: null,
      klas: "H4B",
      type: "leerling",
    },
  ];
}

function buildAccount(): Account {
  return {
    UuId: "demo-account",
    Persoon: {
      Id: DEMO_PERSON_ID,
      Roepnaam: "Noa",
      Tussenvoegsel: "van",
      Achternaam: "Dijk",
      OfficieleVoornamen: "Noa",
      Voorletters: "N.",
      OfficieleTussenvoegsels: "van",
      OfficieleAchternaam: "Dijk",
      Geboortedatum: "2009-04-12",
      GeboorteAchternaam: null,
      GeboortenaamTussenvoegsel: null,
      GebruikGeboortenaam: false,
    },
    Groep: [{ Naam: DEMO_CLASS_NAME, Privileges: [], Links: null }],
  };
}

function buildDataOnce(): DemoData {
  const events = buildEvents();
  const { assignments, versions } = buildAssignments();
  return {
    account: buildAccount(),
    events,
    absences: buildAbsences(events),
    schoolyear: buildSchoolyear(),
    grades: buildGrades(),
    folders: buildFolders(),
    messages: buildMessages(),
    assignments,
    versions,
    contacts: buildContacts(),
    profile: {
      Id: DEMO_PERSON_ID,
      EmailAdres: "noa.van.dijk@demo-college.example",
      EmailAdresPrive: "noa@example.com",
      Mobiel: null,
      EloBerichtenDoorsturen: true,
    },
    addresses: {
      Items: [
        {
          Id: 1,
          Straat: "Demostraat",
          Huisnummer: "12",
          Toevoeging: null,
          Postcode: "1234 AB",
          Woonplaats: "Voorbeeldstad",
          Land: "Nederland",
          Type: "Woon",
          IsGeheim: false,
        },
      ],
    },
    career: {
      Id: DEMO_PERSON_ID,
      StamNr: "DEMO-9001",
      Studie: "Havo",
      Klas: DEMO_CLASS_NAME,
      ExamenNr: null,
      Profielen: "Natuur & Techniek",
    },
    authorization: {
      OudersMogenGegevensZien: true,
      MagInzageOudersInstellen: false,
      MeerderJarigeLeeftijd: 18,
    },
    answers: { Items: [] },
  };
}

let cached: DemoData | null = null;

/** One mutable in-memory dataset per demo session. */
export function getDemoData(): DemoData {
  if (!cached) cached = buildDataOnce();
  return cached;
}

/** Time window filter for date-carrying items (inclusive YYYY-MM-DD). */
function withinDate(
  value: string | null | undefined,
  van: string,
  tot: string,
) {
  const day = (value ?? "").slice(0, 10);
  if (!day) return true;
  return (!van || day >= van) && (!tot || day <= tot);
}

function itemList<T>(items: T[]): { Items: T[] } {
  return { Items: items };
}

function pathOnly(path: string): { path: string; query: URLSearchParams } {
  const clean = path.replace(/^\/+/, "").replace(/^api\//, "");
  const [pathname, qs = ""] = clean.split("?");
  return { path: pathname.replace(/\/+$/, ""), query: new URLSearchParams(qs) };
}

function findVersion(
  data: DemoData,
  id: number,
): AssignmentVersion | undefined {
  return data.versions.find((v) => v.Id === id);
}

/** Router from Magister paths to fixture JSON. Mutations update memory only. */
export function demoMagister<T>(
  method: string,
  path: string,
  body?: unknown,
): T {
  const data = getDemoData();
  const { path: p, query } = pathOnly(path);
  const m = method.toUpperCase();
  const segments = p.split("/");
  const pid = Number(segments[1]);
  const personId = Number.isFinite(pid) && pid > 0 ? pid : DEMO_PERSON_ID;

  // Account / profile
  if (p === "account") return data.account as T;
  if (p === `personen/${personId}/profiel`) return data.profile as T;
  if (p === `personen/${personId}/adressen`) return data.addresses as T;
  if (p === `personen/${personId}/opleidinggegevensprofiel`)
    return data.career as T;
  if (p === `leerlingen/${personId}/autorisatie`)
    return data.authorization as T;
  if (p === `toestemmingen/personen/${personId}/antwoorden`)
    return data.answers as T;

  // Calendar + absences
  if (p === `personen/${personId}/afspraken` && m === "GET") {
    const van = query.get("van") ?? "";
    const tot = query.get("tot") ?? "";
    return itemList(
      data.events.filter((e) => withinDate(e.Start, van, tot)),
    ) as T;
  }
  if (p === `personen/${personId}/afspraken` && m === "POST") {
    const raw = (body ?? {}) as Record<string, unknown>;
    const id = Math.max(...data.events.map((e) => e.Id), 5000) + 1;
    const now = new Date();
    const event: CalendarEvent = {
      ...(data.events[0] as CalendarEvent),
      Id: id,
      Start: String(raw["Start"] ?? now.toISOString()),
      Einde: String(
        raw["Einde"] ?? new Date(now.getTime() + 3600_000).toISOString(),
      ),
      Omschrijving: String(raw["Omschrijving"] ?? "Demo-afspraak"),
      Lokatie: (raw["Lokatie"] as string | null) ?? null,
      Inhoud: (raw["Inhoud"] as string | null) ?? null,
      InfoType: Number(raw["InfoType"] ?? 0),
      Type: Number(raw["Type"] ?? 1),
      self_url: `personen/${personId}/afspraken/${id}`,
      Links: [
        {
          Rel: "Self",
          Href: `/api/personen/${personId}/afspraken/${id}`,
        },
      ],
    };
    data.events.push(event);
    return event as T;
  }
  if (p.startsWith(`personen/${personId}/afspraken/`)) {
    const id = Number(segments[3]);
    const event = data.events.find((e) => e.Id === id);
    if (m === "GET" && event) return event as T;
    if (m === "PUT" && event && body && typeof body === "object") {
      Object.assign(event, body);
      return event as T;
    }
    if (m === "DELETE") {
      const idx = data.events.findIndex((e) => e.Id === id);
      if (idx >= 0) data.events.splice(idx, 1);
      return {} as T;
    }
    if (m === "GET") return {} as T;
  }
  if (p === `personen/${personId}/absenties`) {
    const van = query.get("van") ?? "";
    const tot = query.get("tot") ?? "";
    return itemList(
      data.absences.filter((a) => withinDate(a.Start, van, tot)),
    ) as T;
  }

  // School years + grades
  if (p === `leerlingen/${personId}/aanmeldingen`)
    return itemList([data.schoolyear]) as T;
  if (p.startsWith(`leerlingen/${personId}/aanmeldingen/`)) {
    return itemList([data.schoolyear]) as T;
  }
  if (
    p.startsWith(`personen/${personId}/aanmeldingen/`) &&
    p.includes("/cijfers/cijferoverzichtvooraanmelding")
  ) {
    return itemList(data.grades) as T;
  }
  if (p.includes("/cijfers/extracijferkolominfo/")) {
    const colId = Number(segments.at(-1));
    const grade = data.grades.find((g) => g.CijferKolom.Id === colId);
    return {
      Weging: grade?.Weging ?? 1,
      WerkInformatieOmschrijving: grade?.description ?? null,
      KolomOmschrijving: grade?.CijferKolom.KolomOmschrijving ?? null,
      WerkinformatieDatumIngevoerd: grade?.DatumIngevoerd ?? null,
    } as T;
  }
  if (p === `personen/${personId}/cijfers/laatste`) {
    const top = Number(query.get("top") ?? 5);
    const sorted = [...data.grades].sort((a, b) =>
      (b.DatumIngevoerd ?? "").localeCompare(a.DatumIngevoerd ?? ""),
    );
    return itemList(sorted.slice(0, Number.isFinite(top) ? top : 5)) as T;
  }

  // Messages
  if (p === "berichten/mappen/alle") return itemList(data.folders) as T;
  const mapMatch = /^berichten\/mappen\/(\d+)\/berichten$/.exec(p);
  if (mapMatch) {
    const mapId = Number(mapMatch[1]);
    const top = Number(query.get("top") ?? 50);
    const skip = Number(query.get("skip") ?? 0);
    const list = data.messages
      .filter((msg) => msg.mapId === mapId)
      .sort((a, b) => (b.verzondenOp ?? "").localeCompare(a.verzondenOp ?? ""));
    return itemList(list.slice(skip, skip + top)) as T;
  }
  const messageMatch = /^berichten\/berichten\/(\d+)(\/bijlagen)?$/.exec(p);
  if (messageMatch) {
    const id = Number(messageMatch[1]);
    if (messageMatch[2]) return { items: [] } as T;
    const msg = data.messages.find((x) => x.id === id);
    return (msg ?? {}) as T;
  }
  if (p === "berichten/berichten" && m === "PATCH") {
    const raw = (body ?? {}) as {
      berichten?: Array<{
        berichtId?: number;
        operations?: Array<{ path?: string; value?: unknown }>;
      }>;
    };
    for (const patch of raw.berichten ?? []) {
      const msg = data.messages.find((x) => x.id === patch.berichtId);
      if (!msg) continue;
      for (const op of patch.operations ?? []) {
        if (op.path === "/IsGelezen") msg.isGelezen = op.value === true;
        if (op.path === "/MapId" && typeof op.value === "number")
          msg.mapId = op.value;
      }
      if (msg.isGelezen) {
        const folder = data.folders.find((f) => f.id === msg.mapId);
        if (folder && folder.aantalOngelezen > 0)
          folder.aantalOngelezen = Math.max(0, folder.aantalOngelezen - 1);
      }
    }
    return {} as T;
  }
  if (p === "berichten/berichten" && m === "POST") {
    const raw = (body ?? {}) as Record<string, unknown>;
    const id = Math.max(...data.messages.map((x) => x.id), 8000) + 1;
    const msg: Message = {
      id,
      onderwerp: String(raw["onderwerp"] ?? "(Geen onderwerp)"),
      mapId: 2,
      afzender: { id: DEMO_PERSON_ID, naam: "Noa van Dijk" },
      heeftPrioriteit: raw["heeftPrioriteit"] === true,
      heeftBijlagen: false,
      isGelezen: true,
      verzondenOp: new Date().toISOString(),
      doorgestuurdOp: null,
      beantwoordOp: null,
      links: messageLinks(id),
      inhoud: String(raw["inhoud"] ?? ""),
      ontvangers: null,
      kopieOntvangers: null,
      blindeKopieOntvangers: null,
    };
    data.messages.push(msg);
    return msg as T;
  }
  if (p === "berichten/berichten" && m === "DELETE") {
    const ids = Array.isArray(body)
      ? body.map((x) => Number((x as { berichtId?: number }).berichtId))
      : [];
    for (const id of ids) {
      const idx = data.messages.findIndex((x) => x.id === id);
      if (idx >= 0) data.messages.splice(idx, 1);
    }
    return {} as T;
  }

  // Contacts
  if (p === "contacten/personen") {
    const q = (query.get("q") ?? "").toLowerCase().trim();
    const top = Number(query.get("top") ?? 250);
    const list = data.contacts.filter((c) => {
      if (!q) return true;
      return `${c.roepnaam ?? ""} ${c.tussenvoegsel ?? ""} ${c.achternaam}`
        .toLowerCase()
        .includes(q);
    });
    return itemList(list.slice(0, Number.isFinite(top) ? top : 250)) as T;
  }

  // Assignments
  if (p === `personen/${personId}/opdrachten` && m === "GET") {
    const start = query.get("startdatum") ?? "";
    const end = query.get("einddatum") ?? "";
    const top = Number(query.get("top") ?? 50);
    const skip = Number(query.get("skip") ?? 0);
    const list = data.assignments
      .filter((a) => withinDate(a.InleverenVoor, start, end))
      .sort((a, b) => b.InleverenVoor.localeCompare(a.InleverenVoor));
    return itemList(list.slice(skip, skip + top)) as T;
  }
  if (p.startsWith(`personen/${personId}/opdrachten/`)) {
    const parts = p.split("/");
    const assignmentId = Number(parts[3]);
    if (parts[4] === "versies") {
      const versionId = Number(parts[5]);
      const version =
        findVersion(data, versionId) ??
        data.versions.find((v) => v.OpdrachtId === assignmentId);
      return (version ?? {}) as T;
    }
    const assignment = data.assignments.find((a) => a.Id === assignmentId);
    if (m === "GET") return (assignment ?? {}) as T;
    if (m === "POST" && assignment) {
      assignment.IngeleverdOp = new Date().toISOString();
      assignment.StatusLaatsteOpdrachtVersie = 2;
      return {} as T;
    }
  }

  // Uploads (never reaches a real network)
  if (p === "bestanden/upload" && m === "POST") {
    return {
      id: 9901,
      storageId: "demo-storage",
      uri: "demo://upload",
      method: "PUT",
    } as T;
  }
  if (p === "bestanden" && m === "POST") {
    return [
      { Id: 9902, Naam: "demo-bijlage.pdf", ContentType: "application/pdf" },
    ] as T;
  }

  // Empty passthroughs for the pages outside the demo tour.
  if (m === "GET") return itemList([]) as T;
  return {} as T;
}

/** Scripted AI answers: no provider, no key, no network. */
export function demoAiProxy(op: string, body: unknown): unknown {
  if (op === "validate") return { ok: true };
  if (op === "models") {
    return { models: ["friday-demo-1", "friday-demo-mini"] };
  }
  return { content: demoAnswer(body), toolCalls: [] };
}

export function demoAiAnswerFor(body: unknown): string {
  return demoAnswer(body);
}

function lastUserText(body: unknown): string {
  const raw = body as {
    messages?: Array<{ role?: string; content?: unknown }>;
  };
  const messages = Array.isArray(raw?.messages) ? raw.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (
      messages[i]?.role === "user" &&
      typeof messages[i]?.content === "string"
    )
      return messages[i].content as string;
  }
  return "";
}

function demoAnswer(body: unknown): string {
  const text = lastUserText(body).toLowerCase();
  if (/cijfer|gemiddeld|score|rapport/.test(text)) {
    return (
      "In de demo heb je 15 cijfers. Je hoogste cijfer is een 9,8 voor Informatica, " +
      "maar dat kaartje ligt nog in een pakket. Je Wiskunde B ging van 5,4 naar 8,4: " +
      "mooi gestegen! Open **Cijfers** om je pakket te trekken."
    );
  }
  if (/plan|huiswerk|leren|studie|toets/.test(text)) {
    return (
      "Dit is een voorbeeldplan voor de komende dagen:\n\n" +
      "1. **Vandaag 16:00-16:45** — Wiskunde 4.3 maken.\n" +
      "2. **Vandaag 19:30-20:15** — Frans woordjes unit 3.\n" +
      "3. **Morgen 16:00-17:00** — Boekverslag Nederlands.\n\n" +
      "Open **Friday's Plan** voor de volledige planning. In de demo wijzig ik niets echt."
    );
  }
  if (/vriend|rooster|delen|qr/.test(text)) {
    return (
      "Je kunt je rooster delen via **Vrienden**. Daar zie je al drie fictieve " +
      "vrienden (Saar, Milan en Yara) en kun je je eigen QR-code openen. " +
      "De link bevat alleen lestijden en vakken, nooit cijfers of berichten."
    );
  }
  if (/wrapped|xp|missie|level/.test(text)) {
    return (
      "Je hebt in deze demo 1.240 XP en level 7 (Meester). Op je dashboard zie je " +
      "je missies en de Wrapped-knop. Wrapped vertelt je schooljaar in een paar " +
      "fictieve slides — leuk om te proberen!"
    );
  }
  if (/bericht|mail/.test(text)) {
    return (
      "Je hebt twee ongelezen berichten: eentje van Friday Demo en eentje van " +
      "mevrouw Meijer over de verplaatste topografie-toets. Open **Berichten** om " +
      "ze te lezen."
    );
  }
  return (
    "Hoi! Ik ben de demo-assistent van Friday. Ik werk met fictieve data en " +
    "gebruik geen API-sleutel of internet. Vraag me bijvoorbeeld naar je cijfers, " +
    "je planning, je vrienden of je Wrapped."
  );
}
