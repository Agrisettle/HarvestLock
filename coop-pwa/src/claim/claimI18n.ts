export type ClaimLocale = "en" | "ha" | "yo" | "ig";

export const CLAIM_LOCALES: { code: ClaimLocale; label: string }[] = [
  { code: "en", label: "English" },
  { code: "ha", label: "Hausa" },
  { code: "yo", label: "Yorùbá" },
  { code: "ig", label: "Igbo" },
];

const en = {
  title: "Receive your payment",
  subtitle: "HarvestLock sent you money from your harvest. Check the details below.",
  loading: "Loading your payment…",
  amountLabel: "Amount",
  commitmentLabel: "Source commitment",
  statusLabel: "Commitment status",
  trancheLabel: "Payment stage",
  createdLabel: "Created",
  choicePrompt: "What do you want to do with this money?",
  cashOut: "Cash out now",
  cashOutHint: "Collect the money through a cash-out agent.",
  keep: "Keep in wallet",
  keepHint: "Leave the money in your wallet for later.",
  chosenCash: "You chose to cash out.",
  chosenKeep: "You chose to keep the money in your wallet.",
  errorLoad: "Could not load this invite.",
  errorChoice: "Could not save your choice.",
  invalidToken: "This invite link is not valid.",
  retry: "Try again",
  languageLabel: "Language",
  "tranche.advance1": "Advance 1",
  "tranche.advance2": "Advance 2",
  "tranche.remainder": "Final payment",
} as const;

export type ClaimKey = keyof typeof en;

const catalogs: Record<ClaimLocale, Partial<Record<ClaimKey, string>>> = {
  en,
  ha: {
    title: "Karɓi kuɗin ku",
    subtitle: "HarvestLock ya aiko muku da kuɗi daga amfanin gonarku. Duba bayanan da ke ƙasa.",
    loading: "Ana ɗauko bayanan kuɗin ku…",
    amountLabel: "Adadin kuɗi",
    commitmentLabel: "Yarjejeniyar asali",
    statusLabel: "Matsayin yarjejeniya",
    trancheLabel: "Matakin biya",
    createdLabel: "An ƙirƙira",
    choicePrompt: "Me kuke so ku yi da kuɗin?",
    cashOut: "Karɓa a matsayin kuɗi yanzu",
    cashOutHint: "Karɓi kuɗin ta hannun wakilin karɓar kuɗi.",
    keep: "Ajiye a walat",
    keepHint: "Bar kuɗin a walat ɗinku don daga baya.",
    chosenCash: "Ka zaɓi karɓar kuɗin.",
    chosenKeep: "Ka zaɓi ajiye kuɗin a walat ɗinka.",
    errorLoad: "Ba a iya ɗauko wannan gayyatar ba.",
    errorChoice: "Ba a iya ajiye zaɓinka ba.",
    invalidToken: "Wannan hanyar gayyata ba ta da inganci.",
    retry: "Sake gwadawa",
    languageLabel: "Harshe",
    "tranche.advance1": "Kuɗin gaba 1",
    "tranche.advance2": "Kuɗin gaba 2",
    "tranche.remainder": "Biyan ƙarshe",
  },
  yo: {
    title: "Gba owó rẹ",
    subtitle: "HarvestLock rán owó sí ọ láti inú ìkórè rẹ. Ẹ wo àlàyé náà ní ìsàlẹ̀.",
    loading: "Ń gba àlàyé owó rẹ…",
    amountLabel: "Iye owó",
    commitmentLabel: "Ìpinnu orísun",
    statusLabel: "Ipò ìpinnu",
    trancheLabel: "Ìpele ìsanwó",
    createdLabel: "Ọjọ́ tí a dá a",
    choicePrompt: "Kí ni ìwọ fẹ́ ṣe pẹ̀lú owó yìí?",
    cashOut: "Gba owó lẹ́sẹ̀kẹsẹ̀",
    cashOutHint: "Gba owó náà lọ́wọ́ olùrànlọ́wọ́ ìsanwó.",
    keep: "Fi sínú àpò owó rẹ",
    keepHint: "Fi owó náà sínú àpò owó rẹ fún ìgbà mìíràn.",
    chosenCash: "O ti yan láti gba owó náà.",
    chosenKeep: "O ti yan láti tọ́jú owó náà nínú àpò owó rẹ.",
    errorLoad: "Kò ṣeé ṣe láti gba àlàyé ìkésíni yìí.",
    errorChoice: "Kò ṣeé ṣe láti fi ìpinnu rẹ pamọ́.",
    invalidToken: "Ìkésíni yìí kò wúlò.",
    retry: "Gbìyànjú lẹ́ẹ̀kan sí i",
    languageLabel: "Èdè",
    "tranche.advance1": "Ìrànlọ́wọ́ 1",
    "tranche.advance2": "Ìrànlọ́wọ́ 2",
    "tranche.remainder": "Ìsanwó ìparí",
  },
  ig: {
    title: "Nata ego gị",
    subtitle: "HarvestLock zigara gị ego sitere na owuwe ihe ubi gị. Lelee nkọwa dị n'okpuru.",
    loading: "Na-ebukota ozi ego gị…",
    amountLabel: "Ọnụ ego",
    commitmentLabel: "Nkwekọrịta isi",
    statusLabel: "Ọnọdụ nkwekọrịta",
    trancheLabel: "Usoro ịkwụ ụgwọ",
    createdLabel: "E mepụtara ya",
    choicePrompt: "Gịnị ka ị chọrọ ime na ego a?",
    cashOut: "Were ego ozugbo",
    cashOutHint: "Nata ego ahụ site n'aka onye na-akwụ ụgwọ.",
    keep: "Debe na akpa ego gị",
    keepHint: "Hapụ ego ahụ na akpa ego gị maka oge ọzọ.",
    chosenCash: "Ị họrọla ịnata ego ahụ.",
    chosenKeep: "Ị họrọla idebe ego ahụ na akpa ego gị.",
    errorLoad: "Enweghị ike ibukota ozi ọkpụkpọ a.",
    errorChoice: "Enweghị ike ichekwa nhọrọ gị.",
    invalidToken: "Ebe njikọ ọkpụkpọ a adịghị irè.",
    retry: "Nwaa ọzọ",
    languageLabel: "Asụsụ",
    "tranche.advance1": "Ego mbụ 1",
    "tranche.advance2": "Ego mbụ 2",
    "tranche.remainder": "Mmecha ịkwụ ụgwọ",
  },
};

export function isClaimLocale(value: unknown): value is ClaimLocale {
  return value === "en" || value === "ha" || value === "yo" || value === "ig";
}

export function claimT(locale: ClaimLocale, key: ClaimKey): string {
  return catalogs[locale]?.[key] ?? en[key] ?? key;
}

export function detectClaimLocale(navigatorLang?: string): ClaimLocale {
  try {
    const stored = localStorage.getItem("harvestlock.locale");
    if (isClaimLocale(stored)) return stored;
  } catch {
    // Storage can be disabled in private browsing.
  }
  if (navigatorLang) {
    const lower = navigatorLang.toLowerCase();
    if (lower.startsWith("ha")) return "ha";
    if (lower.startsWith("yo")) return "yo";
    if (lower.startsWith("ig")) return "ig";
  }
  return "en";
}
