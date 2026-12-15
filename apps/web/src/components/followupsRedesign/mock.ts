// WhatsApp Follow-ups REDESIGN (preview): mock data and the pure rules the page uses. No API call anywhere.
// Every person except the sample row is made up, and the regional texts are sample copy, not approved Meta templates.

export type Lang = "en" | "ta" | "hi" | "te" | "ml" | "kn";
export type LangFilter = Lang | "all";

/** One colour per language: the chip's dot and the row's left border. Kept clear of the status colours. */
export const LANGUAGES: { code: Lang; name: string; native: string; color: string }[] = [
  { code: "en", name: "English", native: "English", color: "#3B82F6" },
  { code: "ta", name: "Tamil", native: "தமிழ்", color: "#8B5CF6" },
  { code: "hi", name: "Hindi", native: "हिन्दी", color: "#F97316" },
  { code: "te", name: "Telugu", native: "తెలుగు", color: "#EC4899" },
  { code: "ml", name: "Malayalam", native: "മലയാളം", color: "#14B8A6" },
  { code: "kn", name: "Kannada", native: "ಕನ್ನಡ", color: "#A8793A" },
];
export const language = (code: Lang) => LANGUAGES.find((l) => l.code === code)!;
export const isLang = (v: string | null): v is Lang => LANGUAGES.some((l) => l.code === v);

export const BUSINESSES = ["Restaurant", "Salon", "Clinic", "Hotel", "Gym"] as const;
export type Business = (typeof BUSINESSES)[number];

/* ================================================================== templates */

export interface Template {
  id: string;
  /** The same message in another language shares the family. */
  family: string;
  name: string;
  language: Lang;
  forBusiness: string;
  approval: "Approved" | "In review";
  body: string;
  buttons: string[];
}

const FRAME: Record<Lang, { body: (what: string) => string; buttons: string[] }> = {
  en: {
    body: (w) => `Hi {{1}}, this is {{2}}. Thank you for your time on the call. We help ${w} automatically. Would you like a short demo?`,
    buttons: ["Book a demo", "Stop messages"],
  },
  ta: {
    body: (w) => `வணக்கம் {{1}}, நாங்கள் {{2}}. அழைப்பில் பேசியதற்கு நன்றி. ${w} ஆகியவற்றை தானாகவே கையாள நாங்கள் உதவுகிறோம். ஒரு சிறிய டெமோ பார்க்க விரும்புகிறீர்களா?`,
    buttons: ["டெமோ வேண்டும்", "செய்திகளை நிறுத்து"],
  },
  hi: {
    body: (w) => `नमस्ते {{1}}, हम {{2}} से हैं। कॉल पर बात करने के लिए धन्यवाद। हम ${w} अपने आप संभालने में मदद करते हैं। क्या आप एक छोटा डेमो देखना चाहेंगे?`,
    buttons: ["डेमो चाहिए", "संदेश रोकें"],
  },
  te: {
    body: (w) => `నమస్కారం {{1}}, మేము {{2}} నుండి. కాల్‌లో మాట్లాడినందుకు ధన్యవాదాలు. ${w} ఆటోమేటిక్‌గా నిర్వహించడంలో మేము సహాయం చేస్తాము. చిన్న డెమో చూడాలనుకుంటున్నారా?`,
    buttons: ["డెమో కావాలి", "సందేశాలు ఆపండి"],
  },
  ml: {
    body: (w) => `നമസ്കാരം {{1}}, ഞങ്ങൾ {{2}} ആണ്. കോളിൽ സംസാരിച്ചതിന് നന്ദി. ${w} സ്വയമേവ കൈകാര്യം ചെയ്യാൻ ഞങ്ങൾ സഹായിക്കുന്നു. ഒരു ചെറിയ ഡെമോ കാണാൻ താൽപ്പര്യമുണ്ടോ?`,
    buttons: ["ഡെമോ വേണം", "സന്ദേശങ്ങൾ നിർത്തുക"],
  },
  kn: {
    body: (w) => `ನಮಸ್ಕಾರ {{1}}, ನಾವು {{2}}. ಕರೆಯಲ್ಲಿ ಮಾತನಾಡಿದ್ದಕ್ಕೆ ಧನ್ಯವಾದಗಳು. ${w} ಸ್ವಯಂಚಾಲಿತವಾಗಿ ನಿರ್ವಹಿಸಲು ನಾವು ಸಹಾಯ ಮಾಡುತ್ತೇವೆ. ಚಿಕ್ಕ ಡೆಮೊ ನೋಡಲು ಬಯಸುವಿರಾ?`,
    buttons: ["ಡೆಮೊ ಬೇಕು", "ಸಂದೇಶ ನಿಲ್ಲಿಸಿ"],
  },
};

const FAMILIES: { family: string; forBusiness: string; what: Record<Lang, string>; inReview?: Lang[] }[] = [
  {
    family: "restaurant",
    forBusiness: "Restaurant",
    what: {
      en: "restaurants handle bookings, enquiries and guest follow-ups",
      ta: "உணவக முன்பதிவுகள், விசாரணைகள், வாடிக்கையாளர் தொடர்புகள்",
      hi: "रेस्टोरेंट की बुकिंग, पूछताछ और फ़ॉलो-अप",
      te: "రెస్టారెంట్ బుకింగ్‌లు, విచారణలు, ఫాలో-అప్‌లను",
      ml: "റെസ്റ്റോറന്റ് ബുക്കിംഗുകൾ, അന്വേഷണങ്ങൾ, ഫോളോ-അപ്പുകൾ എന്നിവ",
      kn: "ರೆಸ್ಟೋರೆಂಟ್ ಬುಕಿಂಗ್, ವಿಚಾರಣೆ ಮತ್ತು ಫಾಲೋ-ಅಪ್‌ಗಳನ್ನು",
    },
  },
  {
    family: "salon",
    forBusiness: "Salon",
    what: {
      en: "salons handle appointments and reminders",
      ta: "சலூன் முன்பதிவுகள், நினைவூட்டல்கள்",
      hi: "सैलून की अपॉइंटमेंट और रिमाइंडर",
      te: "సెలూన్ అపాయింట్‌మెంట్‌లు, రిమైండర్‌లను",
      ml: "സലൂൺ അപ്പോയിന്റ്മെന്റുകളും റിമൈൻഡറുകളും",
      kn: "ಸಲೂನ್ ಅಪಾಯಿಂಟ್‌ಮೆಂಟ್ ಮತ್ತು ರಿಮೈಂಡರ್‌ಗಳನ್ನು",
    },
    inReview: ["kn"],
  },
  {
    family: "clinic",
    forBusiness: "Clinic",
    what: {
      en: "clinics handle appointments and patient reminders",
      ta: "கிளினிக் முன்பதிவுகள், நினைவூட்டல்கள்",
      hi: "क्लिनिक की अपॉइंटमेंट और मरीज़ों के रिमाइंडर",
      te: "క్లినిక్ అపాయింట్‌మెంట్‌లు, రిమైండర్‌లను",
      ml: "ക്ലിനിക് അപ്പോയിന്റ്മെന്റുകളും റിമൈൻഡറുകളും",
      kn: "ಕ್ಲಿನಿಕ್ ಅಪಾಯಿಂಟ್‌ಮೆಂಟ್ ಮತ್ತು ರಿಮೈಂಡರ್‌ಗಳನ್ನು",
    },
    inReview: ["te"],
  },
  {
    family: "general",
    forBusiness: "Any business",
    what: {
      en: "businesses handle customer calls and enquiries",
      ta: "வாடிக்கையாளர் அழைப்புகள், விசாரணைகள்",
      hi: "ग्राहकों की कॉल और पूछताछ",
      te: "కస్టమర్ కాల్‌లు, విచారణలను",
      ml: "ഉപഭോക്തൃ കോളുകളും അന്വേഷണങ്ങളും",
      kn: "ಗ್ರಾಹಕರ ಕರೆಗಳು ಮತ್ತು ವಿಚಾರಣೆಗಳನ್ನು",
    },
  },
];

export const TEMPLATES: Template[] = FAMILIES.flatMap((f) =>
  LANGUAGES.map(({ code }) => ({
    id: `${f.family}:${code}`,
    family: f.family,
    name: code === "en" ? f.family : `${f.family}_${code}`,
    language: code,
    forBusiness: f.forBusiness,
    approval: f.inReview?.includes(code) ? ("In review" as const) : ("Approved" as const),
    body: FRAME[code].body(f.what[code]),
    buttons: FRAME[code].buttons,
  })),
);
export const templateById = (id: string) => TEMPLATES.find((t) => t.id === id);
/** What the Template dropdown offers: the lead's language only, and only what Meta approved. */
export const templatesFor = (lang: Lang) => TEMPLATES.filter((t) => t.language === lang && t.approval === "Approved");

export type Vars = Record<"1" | "2", string>;
export const VAR_LABEL: Record<keyof Vars, string> = { "1": "Customer name", "2": "Our business name" };
export const fillTemplate = (body: string, vars: Vars) => body.replace(/\{\{([12])\}\}/g, (hole, n: keyof Vars) => vars[n].trim() || hole);

/* ================================================================== leads */

export type LeadStatus = "pending" | "scheduled" | "sending" | "sent" | "failed" | "needs_review" | "opted_out";
export type Delivery = "sent" | "delivered" | "read";
export type ErrorCode = "131049" | "131026";
export const META_ERROR: Record<ErrorCode, { short: string; detail: string }> = {
  "131049": { short: "Marketing limit reached, send by SMS", detail: "Meta limits how many marketing messages one person gets. Wait 24 hours, or send by SMS." },
  "131026": { short: "Number not on WhatsApp", detail: "This number can't receive WhatsApp messages. Send by SMS, or check the number." },
};

export type ShadowDecision = "would_send" | "would_wait" | "would_hold";
export const SHADOW_LABEL: Record<ShadowDecision, string> = { would_send: "Would send", would_wait: "Would send later", would_hold: "Would hold for review" };

export interface Lead {
  id: string;
  name: string;
  phone: string;
  business: Business;
  language: Lang;
  callAt: number;
  callSeconds: number;
  summary: string;
  /** In the language the customer spoke. */
  quote: string;
  /** The line where the customer agreed to a WhatsApp message; null = none found. */
  consent: string | null;
  /** 0 to 1. */
  confidence: number;
  transcript: { who: "agent" | "customer"; text: string }[];
  templateId: string;
  vars: Vars;
  status: LeadStatus;
  channel?: "whatsapp" | "sms";
  delivery?: Delivery;
  errorCode?: ErrorCode;
  tagged: boolean;
  sentBy?: string;
  /** When it was sent, or when the send failed. */
  sentAt?: number;
  scheduledFor?: number;
  reviewReason?: string;
  optedOut?: { how: string; at: number };
  deleted?: { by: string; at: number };
  shadow: { decision: ShadowDecision; rule: string };
  /** Mock only: what "Meta" answers when this lead is sent to. */
  simulateError?: ErrorCode;
}

export const ADMIN = "admin@kagzso.com";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const ASK: Record<Lang, string> = {
  en: "Shall I send the details on WhatsApp?",
  ta: "விவரங்களை WhatsApp-ல் அனுப்பலாமா?",
  hi: "क्या मैं जानकारी WhatsApp पर भेज दूँ?",
  te: "వివరాలు WhatsApp లో పంపమంటారా?",
  ml: "വിവരങ്ങൾ WhatsApp-ൽ അയക്കട്ടെ?",
  kn: "ವಿವರಗಳನ್ನು WhatsApp ನಲ್ಲಿ ಕಳುಹಿಸಲೇ?",
};
const YES: Record<Lang, string> = {
  en: "Yes, please send it on WhatsApp.",
  ta: "சரி, WhatsApp-ல் அனுப்புங்கள்.",
  hi: "हाँ, WhatsApp पर भेज दीजिए।",
  te: "సరే, WhatsApp లో పంపండి.",
  ml: "ശരി, WhatsApp-ൽ അയച്ചോളൂ.",
  kn: "ಸರಿ, WhatsApp ನಲ್ಲಿ ಕಳುಹಿಸಿ.",
};

type Seed = Pick<Lead, "name" | "business" | "language" | "summary" | "quote" | "confidence"> &
  Partial<Omit<Lead, "id" | "callAt" | "sentAt" | "shadow">> & {
    /** How long before now. */
    call: number;
    sent?: number;
    shadow?: Lead["shadow"];
  };

const SEEDS: Seed[] = [
  {
    name: "raagul", phone: "+91 88389 31463", business: "Restaurant", language: "en", call: 2 * HOUR, callSeconds: 148, confidence: 1,
    summary: "Restaurant booking enquiries and guest follow-ups",
    quote: "We get a lot of booking enquiries, and nobody follows up with the guests afterwards.",
    status: "sent", delivery: "read", tagged: true, sentBy: ADMIN, sent: 95 * MIN,
  },
  {
    name: "Kavitha S", business: "Salon", language: "ta", call: 35 * MIN, callSeconds: 112, confidence: 0.94,
    summary: "Wants appointment reminders for two salon branches and asked what it costs per month",
    quote: "எங்களுக்கு இரண்டு கிளை இருக்கு. அப்பாயின்ட்மென்ட் நினைவூட்டல் வேண்டும்.",
  },
  {
    name: "Rohit Sharma", business: "Gym", language: "hi", call: 50 * MIN, callSeconds: 96, confidence: 0.88,
    summary: "Interested in automatic renewal calls for gym members whose plans are about to end",
    quote: "मेंबरशिप रिन्यू कराने के लिए हमें रोज़ कॉल करनी पड़ती है।",
    shadow: { decision: "would_wait", rule: "Outside the send window, waits until 10:00 am" },
  },
  {
    name: "Priya Nair", business: "Clinic", language: "ml", call: 3 * HOUR, callSeconds: 131, confidence: 0.91,
    summary: "Clinic wants patients to confirm appointments without staff calling each one",
    quote: "രോഗികളെ ഓരോരുത്തരെയും വിളിക്കാൻ സ്റ്റാഫിന് സമയമില്ല.",
    status: "failed", errorCode: "131049", simulateError: "131049", sentBy: ADMIN, sent: 2 * HOUR,
  },
  {
    name: "Suresh Reddy", business: "Hotel", language: "te", call: 4 * HOUR, callSeconds: 87, confidence: 0.82,
    summary: "Asked how room enquiries after 10 pm can be answered without a night receptionist",
    quote: "రాత్రి పది తర్వాత కాల్‌లు తీసుకునే వాళ్లు లేరు.",
    status: "failed", errorCode: "131026", simulateError: "131026", sentBy: ADMIN, sent: 3 * HOUR,
  },
  {
    name: "Arjun Mehta", business: "Restaurant", language: "hi", call: 5 * HOUR, callSeconds: 164, confidence: 0.97,
    summary: "Runs three outlets, wants one number for table bookings and party orders",
    quote: "तीनों आउटलेट के लिए एक ही नंबर चाहिए।",
    status: "sent", delivery: "delivered", tagged: true, sentBy: ADMIN, sent: 4 * HOUR,
  },
  {
    name: "Anita Verma", business: "Salon", language: "hi", call: 70 * MIN, callSeconds: 54, confidence: 0.58, consent: null,
    summary: "Asked about pricing, then the call dropped before the WhatsApp question",
    quote: "महीने का कितना लगेगा?",
    status: "needs_review", reviewReason: "No consent: the call ended before the customer agreed to a WhatsApp message.",
    shadow: { decision: "would_hold", rule: "No consent evidence" },
  },
  {
    name: "Murugan P", business: "Hotel", language: "ta", call: 26 * HOUR, callSeconds: 102, confidence: 0.64,
    summary: "Said the business is a lodge, but the contact record says restaurant",
    quote: "நாங்க லாட்ஜ் நடத்துறோம், ரூம் புக்கிங் தான் முக்கியம்.",
    status: "needs_review", reviewReason: "Business differs: the customer said hotel, the contact record says restaurant.",
    shadow: { decision: "would_hold", rule: "Business on the call differs from the contact record" },
  },
  {
    name: "Meena Rajan", business: "Restaurant", language: "ta", call: 6 * HOUR, callSeconds: 121, confidence: 0.9,
    summary: "Wants missed calls at lunch time answered and bookings noted down",
    quote: "மதிய நேரத்தில் வரும் அழைப்புகளை எடுக்க முடியவில்லை.",
  },
  {
    name: "Grace Joseph", business: "Salon", language: "en", call: 25 * HOUR, callSeconds: 77, confidence: 0.86,
    summary: "Looking for a way to fill last-minute cancellations from a waiting list",
    quote: "When somebody cancels, that slot just stays empty.",
    simulateError: "131049",
  },
  {
    name: "Lakshmi Devi", business: "Salon", language: "te", call: 27 * HOUR, callSeconds: 90, confidence: 0.79,
    summary: "Wants bridal package enquiries answered in Telugu",
    quote: "పెళ్లి ప్యాకేజీల గురించి చాలా మంది అడుగుతారు.",
    shadow: { decision: "would_hold", rule: "Confidence 0.79 is below 0.80" },
  },
  {
    name: "Faizal K", business: "Restaurant", language: "ml", call: 28 * HOUR, callSeconds: 139, confidence: 0.95,
    summary: "Family restaurant, wants feedback calls after each large booking",
    quote: "വലിയ ബുക്കിംഗിന് ശേഷം അഭിപ്രായം ചോദിക്കണം.",
    status: "sent", delivery: "read", tagged: true, sentBy: ADMIN, sent: 26 * HOUR,
  },
  {
    name: "Karthik V", business: "Clinic", language: "ta", call: 30 * HOUR, callSeconds: 118, confidence: 0.92,
    summary: "Dental clinic, wants a reminder the day before each appointment",
    quote: "முந்தைய நாள் நினைவூட்டினால் நன்றாக இருக்கும்.",
    status: "sent", delivery: "delivered", tagged: true, sentBy: ADMIN, sent: 28 * HOUR,
  },
  {
    name: "Daniel Thomas", business: "Clinic", language: "en", call: 2 * DAY, callSeconds: 105, confidence: 0.89,
    summary: "Asked if the assistant can reschedule appointments, not only book them",
    quote: "Half of our calls are people moving their appointment.",
    status: "sent", delivery: "sent", sentBy: ADMIN, sent: 46 * HOUR,
  },
  {
    name: "Neha Gupta", business: "Clinic", language: "hi", call: 3 * DAY, callSeconds: 93, confidence: 0.84,
    summary: "Skin clinic, wants enquiries from Instagram ads called back quickly",
    quote: "इंस्टाग्राम से आने वाली पूछताछ का जवाब देर से जाता है।",
  },
  {
    name: "Vijay Kumar", business: "Gym", language: "en", call: 4 * DAY, callSeconds: 84, confidence: 0.81,
    summary: "Wants trial visitors followed up two days after their first session",
    quote: "People take one trial class and we never hear from them again.",
    status: "sent", channel: "sms", sentBy: ADMIN, sent: 3 * DAY,
  },
  {
    name: "Joseph Mathew", business: "Hotel", language: "ml", call: 5 * DAY, callSeconds: 61, confidence: 0.49,
    summary: "Unclear if the customer was interested or only being polite",
    quote: "നോക്കാം, പിന്നീട് പറയാം.",
    status: "needs_review", reviewReason: "Low confidence (0.49): the AI could not tell if the customer was interested.",
    shadow: { decision: "would_hold", rule: "Confidence 0.49 is below 0.80" },
  },
  {
    name: "Swathi Rao", business: "Restaurant", language: "te", call: 6 * DAY, callSeconds: 72, confidence: 0.83,
    summary: "Was interested in table bookings, later replied STOP",
    quote: "టేబుల్ బుకింగ్ గురించి చెప్పండి.",
    status: "opted_out", optedOut: { how: "Replied STOP on WhatsApp", at: 5 * DAY },
    shadow: { decision: "would_hold", rule: "Number is on the opt-out list" },
  },
  {
    name: "Imran Sheikh", business: "Restaurant", language: "hi", call: 8 * DAY, callSeconds: 45, confidence: 0.71, consent: null,
    summary: "Asked on the call not to be contacted again",
    quote: "कृपया दोबारा संपर्क न करें।",
    status: "opted_out", optedOut: { how: "Asked on the call", at: 8 * DAY },
    shadow: { decision: "would_hold", rule: "Asked not to be contacted" },
  },
  {
    name: "Test caller", business: "Gym", language: "en", call: 9 * DAY, callSeconds: 21, confidence: 0.4, consent: null,
    summary: "Internal test call",
    quote: "Testing, one two three.",
    deleted: { by: ADMIN, at: 9 * DAY },
    shadow: { decision: "would_hold", rule: "No consent evidence" },
  },
];

/** Times are relative to `now`, so "today" always has leads in it. */
export function mockLeads(now = Date.now()): Lead[] {
  return SEEDS.map(({ call, sent, ...s }, i) => {
    const family = FAMILIES.some((f) => f.forBusiness === s.business) ? s.business.toLowerCase() : "general";
    const preferred = `${family}:${s.language}`;
    const consent = s.consent === undefined ? YES[s.language] : s.consent;
    return {
      phone: `+91 90000 ${String(10 + i).padStart(5, "0")}`,
      callSeconds: 90,
      tagged: false,
      status: "pending",
      ...s,
      id: `lead-${i + 1}`,
      consent,
      callAt: now - call,
      sentAt: sent === undefined ? undefined : now - sent,
      channel: s.channel ?? (sent === undefined ? undefined : "whatsapp"),
      templateId: templatesFor(s.language).some((t) => t.id === preferred) ? preferred : `general:${s.language}`,
      vars: { "1": s.name, "2": "Kagzso" },
      optedOut: s.optedOut && { ...s.optedOut, at: now - s.optedOut.at },
      deleted: s.deleted && { ...s.deleted, at: now - s.deleted.at },
      shadow: s.shadow ?? { decision: "would_send", rule: "Passed every rule" },
      transcript: [
        { who: "customer", text: s.quote },
        ...(consent ? ([{ who: "agent", text: ASK[s.language] }, { who: "customer", text: consent }] as const) : []),
      ],
    };
  });
}

/* ================================================================== tabs, filters, counters */

export type Tab = "leads" | "needs_review" | "templates" | "shadow" | "auto" | "optouts" | "deleted" | "all";
export const TABS: { value: Tab; label: string }[] = [
  { value: "leads", label: "Leads" },
  { value: "needs_review", label: "Needs review" },
  { value: "templates", label: "Templates" },
  { value: "shadow", label: "Shadow decisions" },
  { value: "auto", label: "Auto-sent" },
  { value: "optouts", label: "Opt-outs" },
  { value: "deleted", label: "Deleted" },
  { value: "all", label: "All" },
];
export const isTab = (v: string | null): v is Tab => TABS.some((t) => t.value === v);

export function leadsInTab(leads: Lead[], tab: Tab): Lead[] {
  if (tab === "deleted") return leads.filter((l) => l.deleted);
  const live = leads.filter((l) => !l.deleted);
  if (tab === "leads") return live.filter((l) => l.status !== "needs_review" && l.status !== "opted_out");
  if (tab === "needs_review") return live.filter((l) => l.status === "needs_review");
  if (tab === "optouts") return live.filter((l) => l.status === "opted_out");
  if (tab === "shadow" || tab === "all") return live;
  return []; // Auto-sent: Shadow mode sends nothing. Templates are not leads.
}

export type StatusFilter = "all" | "pending" | "scheduled" | "sent" | "delivered" | "read" | "failed" | "tagged";
export const STATUS_FILTERS: { value: StatusFilter; label: string }[] = [
  { value: "all", label: "Any status" },
  { value: "pending", label: "Pending" },
  { value: "scheduled", label: "Scheduled" },
  { value: "sent", label: "Sent (all)" },
  { value: "delivered", label: "Delivered" },
  { value: "read", label: "Read" },
  { value: "failed", label: "Failed" },
  { value: "tagged", label: "Tagged" },
];
export type DateFilter = "any" | "today" | "yesterday" | "7d" | "30d" | "custom";
export const DATE_FILTERS: { value: DateFilter; label: string }[] = [
  { value: "any", label: "Any date" },
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "custom", label: "Custom range" },
];

export interface Filters {
  search: string;
  business: Business | "all";
  status: StatusFilter;
  date: DateFilter;
  /** yyyy-mm-dd, used by the custom range (both days included). */
  from: string;
  to: string;
}
export const NO_FILTERS: Filters = { search: "", business: "all", status: "all", date: "any", from: "", to: "" };
export const activeFilterCount = (f: Filters) =>
  [f.search.trim() !== "", f.business !== "all", f.status !== "all", f.date === "custom" ? !!(f.from || f.to) : f.date !== "any"].filter(Boolean).length;

const startOfDay = (t: number) => new Date(t).setHours(0, 0, 0, 0);
/** Whole calendar days between `t` and `now` (0 = today, 1 = yesterday). */
export const daysAgo = (t: number, now = Date.now()) => Math.round((startOfDay(now) - startOfDay(t)) / DAY);

function inDateRange(t: number, f: Filters, now: number): boolean {
  if (f.date === "any") return true;
  if (f.date === "custom") return (!f.from || t >= new Date(`${f.from}T00:00`).getTime()) && (!f.to || t < new Date(`${f.to}T00:00`).getTime() + DAY);
  const d = daysAgo(t, now);
  return f.date === "today" ? d === 0 : f.date === "yesterday" ? d === 1 : d < (f.date === "7d" ? 7 : 30);
}

function hasStatus(l: Lead, s: StatusFilter): boolean {
  if (s === "all") return true;
  if (s === "tagged") return l.tagged;
  if (s === "delivered" || s === "read") return l.status === "sent" && l.delivery === s;
  return l.status === s;
}

export function applyFilters(leads: Lead[], f: Filters, now = Date.now()): Lead[] {
  const text = f.search.trim().toLowerCase();
  const digits = text.replace(/[\s+()-]/g, "");
  return leads.filter(
    (l) =>
      (!text || l.name.toLowerCase().includes(text) || (/^\d+$/.test(digits) && l.phone.replace(/\D/g, "").includes(digits))) &&
      (f.business === "all" || l.business === f.business) &&
      hasStatus(l, f.status) &&
      inDateRange(l.callAt, f, now),
  );
}

export interface Stat {
  value: number;
  /** Against yesterday; for Needs review, how many of them came in today. */
  change: number;
}
export function stats(leads: Lead[], now = Date.now()): Record<"leads" | "review" | "sent" | "failed", Stat> {
  const live = leads.filter((l) => !l.deleted);
  const on = (day: number, at: (l: Lead) => number | undefined, list: Lead[]) =>
    list.filter((l) => {
      const t = at(l);
      return t !== undefined && daysAgo(t, now) === day;
    }).length;
  const perDay = (list: Lead[], at: (l: Lead) => number | undefined): Stat => {
    const value = on(0, at, list);
    return { value, change: value - on(1, at, list) };
  };
  const review = live.filter((l) => l.status === "needs_review");
  return {
    leads: perDay(live, (l) => l.callAt),
    review: { value: review.length, change: on(0, (l) => l.callAt, review) },
    sent: perDay(live.filter((l) => l.status === "sent"), (l) => l.sentAt),
    failed: perDay(live.filter((l) => l.status === "failed"), (l) => l.sentAt),
  };
}

/** A person can send to it: not waiting for review, not opted out, not already on its way. */
export const canSend = (l: Lead) => !l.deleted && (l.status === "pending" || l.status === "scheduled" || l.status === "failed");

/* ================================================================== small formatters */

export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
export const fmtTime = (t: number) => new Date(t).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
export function fmtDay(t: number): string {
  const d = daysAgo(t);
  if (d === 0) return "Today";
  if (d === 1) return "Yesterday";
  return new Date(t).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
}
export const fmtWhen = (t: number) => `${fmtDay(t)}, ${fmtTime(t)}`;
export const fmtLength = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
