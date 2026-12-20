/**
 * Field labels for the agreement PDF, English plus the three cooperative
 * languages already supported for SMS copy (src/sms/templates.ts).
 *
 * These are short field-name labels, not prose, so they don't need the
 * markdown-table drift test sms/templates.ts has — but they are
 * draft/unreviewed translations, the same caveat the PR for #556 calls
 * out: before shipping to real cooperatives they should go through the
 * same native-speaker review docs/sms-templates.{yoruba,hausa,igbo}.md
 * already got.
 */

export const AGREEMENT_LOCALES = ["en", "yo", "ha", "ig"] as const;
export type AgreementLocale = (typeof AGREEMENT_LOCALES)[number];

export function isAgreementLocale(value: unknown): value is AgreementLocale {
  return typeof value === "string" && (AGREEMENT_LOCALES as readonly string[]).includes(value);
}

export interface AgreementLabelSet {
  title: string;
  intro: string;
  buyer: string;
  cooperative: string;
  warehouseOperator: string;
  token: string;
  totalAmount: string;
  advance1Bps: string;
  advance2Bps: string;
  claimWindowSecs: string;
  remainderWindowSecs: string;
  deliveryDeadline: string;
  contractedQuantity: string;
  gradePriceBps: string;
  oracleHeading: string;
  oracleContract: string;
  priceAsset: string;
  oracleMaxAgeSecs: string;
  denominatedAmount: string;
  noOracle: string;
  hashFooter: string;
  contractIdLabel: string;
}

export const AGREEMENT_LABELS: Record<AgreementLocale, AgreementLabelSet> = {
  en: {
    title: "HarvestLock Commitment Agreement",
    intro: "This document states, in plain language, the terms locked into the on-chain commitment below. It is a readable copy of those terms, not a separate agreement.",
    buyer: "Buyer",
    cooperative: "Cooperative",
    warehouseOperator: "Warehouse operator",
    token: "Settlement token",
    totalAmount: "Total committed amount",
    advance1Bps: "First advance (basis points of total)",
    advance2Bps: "Second advance (basis points of total)",
    claimWindowSecs: "Claim window (seconds)",
    remainderWindowSecs: "Remainder window (seconds)",
    deliveryDeadline: "Delivery deadline (unix seconds)",
    contractedQuantity: "Contracted quantity",
    gradePriceBps: "Grade price schedule (basis points per grade)",
    oracleHeading: "Price oracle",
    oracleContract: "Oracle contract",
    priceAsset: "Price asset",
    oracleMaxAgeSecs: "Maximum price age (seconds)",
    denominatedAmount: "Denominated amount",
    noOracle: "No price oracle is configured for this commitment.",
    hashFooter: "Terms hash (sha256)",
    contractIdLabel: "Commitment contract ID",
  },
  yo: {
    title: "Àdéhùn Ìfaramọ́ HarvestLock",
    intro: "Ìwé yìí ṣàpèjúwe, ní èdè tí ó rọrùn, àwọn ọ̀rọ̀ tí a ti dì sínú ìfaramọ́ lórí ẹ̀wọ̀n (chain) tí ó wà nísàlẹ̀. Ó jẹ́ ẹ̀dà tí a lè kàwé fún àwọn ọ̀rọ̀ wọ̀nyí, kì í ṣe àdéhùn ọ̀tọ̀.",
    buyer: "Olùrà",
    cooperative: "Ẹgbẹ́ Alájọṣepọ̀",
    warehouseOperator: "Olùdarí ilé ìpamọ́",
    token: "Owó ìpinnu (token)",
    totalAmount: "Iye owó lápapọ̀ tí a dá",
    advance1Bps: "Owó ìṣáájú kìíní (bps nínú lápapọ̀)",
    advance2Bps: "Owó ìṣáájú kejì (bps nínú lápapọ̀)",
    claimWindowSecs: "Àkókò ẹ̀tọ́ gbígbà (ìṣẹ́jú-àáyá)",
    remainderWindowSecs: "Àkókò ìyókù (ìṣẹ́jú-àáyá)",
    deliveryDeadline: "Ọjọ́ ìkẹyìn ìfijíṣẹ́ (unix seconds)",
    contractedQuantity: "Iye ọjà tí a dá lé lórí",
    gradePriceBps: "Iye owó fún ìpele kọ̀ọ̀kan (bps)",
    oracleHeading: "Ìwọ̀n owó (oracle)",
    oracleContract: "Ẹ̀wọ̀n oracle",
    priceAsset: "Ohun ìní owó",
    oracleMaxAgeSecs: "Àkókò tó ga jùlọ fún iye owó (ìṣẹ́jú-àáyá)",
    denominatedAmount: "Iye owó tí a yípadà sí",
    noOracle: "Kò sí ìwọ̀n owó (oracle) tí a ṣètò fún ìfaramọ́ yìí.",
    hashFooter: "Hash àwọn ọ̀rọ̀ (sha256)",
    contractIdLabel: "ID ẹ̀wọ̀n ìfaramọ́",
  },
  ha: {
    title: "Yarjejeniyar Jingina ta HarvestLock",
    intro: "Wannan takarda ta bayyana, da harshe mai sauƙi, sharuɗɗan da aka kulle a cikin jingina akan sarkar (chain) a ƙasa. Kwafi ne mai karantawa na waɗannan sharuɗɗan, ba sabuwar yarjejeniya ba ce.",
    buyer: "Mai saye",
    cooperative: "Ƙungiyar haɗin gwiwa",
    warehouseOperator: "Mai tafiyar da rumbun ajiya",
    token: "Kuɗin biyan ƙarshe",
    totalAmount: "Jimillar kuɗin da aka jinginar",
    advance1Bps: "Kuɗin gaba na farko (bps na jimilla)",
    advance2Bps: "Kuɗin gaba na biyu (bps na jimilla)",
    claimWindowSecs: "Lokacin da'awa (daƙiƙoƙi)",
    remainderWindowSecs: "Lokacin ragowar kuɗi (daƙiƙoƙi)",
    deliveryDeadline: "Ƙarshen ranar isarwa (unix seconds)",
    contractedQuantity: "Yawan kayan da aka jinginar",
    gradePriceBps: "Jadawalin farashi na kowane matsayi (bps)",
    oracleHeading: "Oracle na farashi",
    oracleContract: "Kwangilar oracle",
    priceAsset: "Kadarar farashi",
    oracleMaxAgeSecs: "Iyakar tsufan farashi (daƙiƙoƙi)",
    denominatedAmount: "Adadin da aka canza",
    noOracle: "Babu oracle na farashi da aka tsara wa wannan jingina.",
    hashFooter: "Hash na sharuɗɗa (sha256)",
    contractIdLabel: "ID na kwangilar jingina",
  },
  ig: {
    title: "Nkwekọrịta Nkwado nke HarvestLock",
    intro: "Akwụkwọ a na-akọwa, n'asụsụ dị mfe, usoro ndị e kpọchiri n'ime nkwado dị na ntanetị (chain) dị n'okpuru. Ọ bụ ndepụta a pụrụ ịgụ nke usoro ndị a, ọ bụghị nkwekọrịta ọzọ.",
    buyer: "Onye na-azụ ahịa",
    cooperative: "Otu Mkpakọrịta",
    warehouseOperator: "Onye na-elekọta ụlọ nkwakọba",
    token: "Mkpụrụ ego nkwụghachi",
    totalAmount: "Mkpokọta ego e nyere na nkwado",
    advance1Bps: "Ego mbu nke mbụ (bps nke mkpokọta)",
    advance2Bps: "Ego mbu nke abụọ (bps nke mkpokọta)",
    claimWindowSecs: "Oge nrịta (sekọnd)",
    remainderWindowSecs: "Oge nke fọdụrụ (sekọnd)",
    deliveryDeadline: "Ụbọchị ikpeazụ nke nnyefe (unix seconds)",
    contractedQuantity: "Ọnụ ọgụgụ ngwaahịa e kwekọrịtara",
    gradePriceBps: "Usoro ọnụahịa kwa ọkwa (bps)",
    oracleHeading: "Ihe nlele ọnụahịa (oracle)",
    oracleContract: "Nkwekọrịta oracle",
    priceAsset: "Ngwaahịa ọnụahịa",
    oracleMaxAgeSecs: "Oke oge ọnụahịa (sekọnd)",
    denominatedAmount: "Ego e gbanwere",
    noOracle: "Enweghị oracle ọnụahịa e hazịrị maka nkwado a.",
    hashFooter: "Hash nke usoro (sha256)",
    contractIdLabel: "ID nkwekọrịta nkwado",
  },
};
