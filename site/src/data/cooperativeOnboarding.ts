export type CooperativeLang = "en" | "ha" | "yo" | "ig";

export interface LanguageLink {
  code: CooperativeLang;
  label: string;
  href: string;
}

export interface ConceptCard {
  title: string;
  body: string;
}

export interface CooperativeOnboardingContent {
  lang: CooperativeLang;
  nativeName: string;
  pageTitle: string;
  eyebrow: string;
  heading: string;
  lede: string;
  backLabel: string;
  languageSwitcherLabel: string;
  walkthroughTitle: string;
  walkthroughIntro: string;
  audioSrc: string;
  audioLabel: string;
  audioPendingNote: string;
  transcriptTitle: string;
  transcriptLines: string[];
  conceptsTitle: string;
  concepts: ConceptCard[];
  stepsTitle: string;
  steps: string[];
  safetyTitle: string;
  safetyPoints: string[];
  testnetNote: string;
}

export const COOPERATIVE_LANGUAGE_LINKS: LanguageLink[] = [
  { code: "en", label: "English", href: "/cooperatives.html" },
  { code: "ha", label: "Hausa", href: "/cooperatives-ha.html" },
  { code: "yo", label: "Yorùbá", href: "/cooperatives-yo.html" },
  { code: "ig", label: "Igbo", href: "/cooperatives-ig.html" },
];

export const COOPERATIVE_ONBOARDING_CONTENT: Record<
  CooperativeLang,
  CooperativeOnboardingContent
> = {
  en: {
    lang: "en",
    nativeName: "English",
    pageTitle: "Cooperative Onboarding — HarvestLock",
    eyebrow: "Plain-language guide for cooperatives",
    heading: "How HarvestLock works for your cooperative",
    lede: "A simple guide to forward crop commitments, escrow protection, advance payments, and recording member farmer shares.",
    backLabel: "HarvestLock",
    languageSwitcherLabel: "Choose language",
    walkthroughTitle: "Audio walkthrough",
    walkthroughIntro:
      "Listen to a short plain-language summary of how a commitment moves from agreement to delivery.",
    audioSrc: "/audio/cooperatives-en.mp3",
    audioLabel: "Play English cooperative onboarding walkthrough",
    audioPendingNote:
      "Audio file placeholder: native-speaker recording is pending review. Read the full walkthrough script below.",
    transcriptTitle: "Walkthrough script",
    transcriptLines: [
      "1. You and the buyer agree on crop quantity, price, and delivery deadlines before harvest.",
      "2. The buyer locks a deposit into a Soroban escrow contract—neither party can change the rules alone.",
      "3. Your cooperative can claim agreed advance tranches before harvest and record each member farmer's share.",
      "4. Once the independent warehouse confirms delivery and grade, the remaining payment is released.",
    ],
    conceptsTitle: "Three ideas to know",
    concepts: [
      {
        title: "Escrow",
        body: "The buyer's payment is held by a Soroban contract on Stellar, not by the buyer or HarvestLock. It releases funds only when the agreed delivery and warehouse steps are completed.",
      },
      {
        title: "Advances",
        body: "At lock-in, the buyer deposits the agreed advance tranches. Your cooperative can claim each advance once its window opens, helping cover pre-harvest costs.",
      },
      {
        title: "Member shares",
        body: "Your cooperative records each member farmer's share on-chain at lock-in using privacy-preserving hashes—no phone numbers or personal IDs are stored on-chain.",
      },
    ],
    stepsTitle: "What you will do",
    steps: [
      "Open Freighter and make sure it is set to Stellar testnet.",
      "Open the HarvestLock cooperative app and connect your cooperative's wallet.",
      "Review the commitment amount, delivery terms, deadlines (shown in UTC), and wallet addresses before approving.",
      "Approve actions in Freighter when prompted. Multi-party actions (such as cancellation or dispute resolution) require each party to sign from their own wallet.",
      "Check HarvestLock to track recorded status and claim advances when their windows open.",
    ],
    safetyTitle: "Keep your wallet safe",
    safetyPoints: [
      "Use a wallet controlled by your cooperative and follow your organization's approval process.",
      "Never share your recovery phrase, private key, or wallet password with a buyer, warehouse, or HarvestLock support.",
      "Wallet approvals cannot be easily undone once recorded—always check the details first.",
    ],
    testnetNote:
      "HarvestLock currently runs on Stellar testnet for learning and testing. Testnet tokens have no cash value.",
  },
  ha: {
    lang: "ha",
    nativeName: "Hausa",
    pageTitle: "Jagoran Haɗin Gwiwa — HarvestLock",
    eyebrow: "Jagora mai sauƙin fahimta ga ƙungiyoyin manoma",
    heading: "Yadda HarvestLock ke aiki ga ƙungiyar ku",
    lede: "Sauƙaƙan bayani kan yarjejeniyar amfanin gona kafin girbi, ajiyar kuɗi ta escrow, kuɗin gaba, da rabon kason manoma.",
    backLabel: "HarvestLock",
    languageSwitcherLabel: "Zaɓi harshe",
    walkthroughTitle: "Sauraron bayani",
    walkthroughIntro:
      "Saurari taƙaitaccen bayani cikin sauƙin harshe kan yadda yarjejeniya ke tafiya har zuwa lokacin isar da amfanin gona.",
    audioSrc: "/audio/cooperatives-ha.mp3",
    audioLabel: "Kunna bayanin murya na Hausa",
    audioPendingNote:
      "Ana jiran kammala nadar murya da bitar ƙwararren mai magana da Hausa. Karanta cikakken bayanin a ƙasa.",
    transcriptTitle: "Rubutun bayanin murya",
    transcriptLines: [
      "1. Ku da mai saye za ku amince da adadin amfanin gona, farashi, da ranar isarwa kafin girbi.",
      "2. Mai saye zai kulle kuɗin ajiya a cikin kwangilar escrow ta Soroban—babu wanda zai iya sauya ƙa'idar shi kaɗai.",
      "3. Ƙungiyar ku za ta iya karɓar kuɗin gaba (advances) kafin girbi kuma ta rubuta kason kowane manomi.",
      "4. Da zarar ma'ajiyar kaya mai zaman kanta ta tabbatar da isarwa da inganci, za a saki sauran kuɗin.",
    ],
    conceptsTitle: "Muhimman abubuwa uku",
    concepts: [
      {
        title: "Ajiyar Escrow",
        body: "Kwangilar Soroban ce ke riƙe kuɗin mai saye a kan Stellar, ba mai saye ko HarvestLock ba. Ba za a saki kuɗi ba sai an cika sharuɗɗan isarwa da tabbatarwar ma'ajiya.",
      },
      {
        title: "Kuɗin Gaba (Advances)",
        body: "Lokacin kulle yarjejeniya, mai saye yana ajiye kason kuɗin gaba. Ƙungiyar ku za ta iya karɓar kowane kaso da zarar lokacinsa ya buɗe don biyan buƙatun kafin girbi.",
      },
      {
        title: "Kason Manoma (Member shares)",
        body: "Ƙungiyar ku tana rubuta kason kowane manomi a kan blockchain ta hanyar lambobin sirri (hashes) ba tare da bayyana lambar waya ko suna ba.",
      },
    ],
    stepsTitle: "Matakan da za ku bi",
    steps: [
      "Buɗe walat ɗin Freighter ku tabbata yana kan Stellar testnet.",
      "Buɗe shafin HarvestLock na ƙungiya ku haɗa walat ɗin ƙungiyar ku.",
      "Duba adadin kuɗi, sharuɗɗan isarwa, ranakun ƙarshe (a lokacin UTC), da adiresoshin walat kafin amincewa.",
      "Amince da ayyuka a Freighter idan an buƙata. Ayyukan da ke buƙatar ƙungiyoyi fiye da ɗaya suna buƙatar kowa ya sa hannu daga walat ɗinsa.",
      "Koma HarvestLock don duba matsayin yarjejeniya da karɓar kuɗin gaba idan lokaci ya yi.",
    ],
    safetyTitle: "Tsaron walat ɗin ku",
    safetyPoints: [
      "Ku yi amfani da walat ɗin da ƙungiyar ku ke iko da shi kuma ku bi ƙa'idojin amincewa na ƙungiya.",
      "Kada ku taɓa raba kalmomin sirri (recovery phrase), private key, ko kalmar wucewa da kowa.",
      "Da zarar an amince da aiki a walat, ba lallai ne a iya mayar da shi baya ba—ku duba komai da kyau kafin amincewa.",
    ],
    testnetNote:
      "HarvestLock yana aiki a kan Stellar testnet ne a yanzu don koyo da gwaji. Kuɗin testnet ba su da darajar kuɗi na gaske.",
  },
  yo: {
    lang: "yo",
    nativeName: "Yorùbá",
    pageTitle: "Ìtọ́sọ́nà fún Ẹgbẹ́ Àgbẹ̀ — HarvestLock",
    eyebrow: "Ìtọ́sọ́nà tó rọrùn fún àwọn ẹgbẹ́ àgbẹ̀",
    heading: "Bí HarvestLock ṣe ń ṣiṣẹ́ fún ẹgbẹ́ yín",
    lede: "Àlàyé tó rọrùn nípa àdéhùn ọjà kí ìkórè tó dé, ìpamọ́ owó (escrow), owó ìṣáájú, àti pípín ìpín àwọn àgbẹ̀.",
    backLabel: "HarvestLock",
    languageSwitcherLabel: "Yan èdè",
    walkthroughTitle: "Àlàyé ohùn",
    walkthroughIntro:
      "Ẹ tẹ́tí sí àkótán àlàyé ní èdè tó rọrùn nípa bí àdéhùn ṣe ń lọ láti ìbẹ̀rẹ̀ títí dé ìfijiṣẹ́.",
    audioSrc: "/audio/cooperatives-yo.mp3",
    audioLabel: "Tẹ́ àlàyé ohùn Yorùbá",
    audioPendingNote:
      "A ń retí ìforúkọsílẹ̀ ohùn àti àyẹ̀wò láti ọ̀dọ̀ agbọ́rọ̀sọ Yorùbá. Ẹ ka àkọsílẹ̀ àlàyé ní ìsàlẹ̀.",
    transcriptTitle: "Àkọsílẹ̀ àlàyé ohùn",
    transcriptLines: [
      "1. Ẹ̀yin àti olùrà yóò fohùn ṣọ̀kan lórí iye ọjà, owó rẹ̀, àti ọjọ́ ìfijiṣẹ́ kí ìkórè tó dé.",
      "2. Olùrà yóò fi owó ìdogo pamọ́ sínú àdéhùn escrow Soroban—ẹnikẹ́ni ò lè yí òfin náà padà nìkan.",
      "3. Ẹgbẹ́ yín lè gba owó ìṣáájú (advances) kí ìkórè tó dé kí ẹ sì kọ ìpín àgbẹ̀ kọ̀ọ̀kan sílẹ̀.",
      "4. Tí ilé-ìkóhun-sí tó dá dúró bá ti jẹ́rìí sí ìfijiṣẹ́ àti ìpele ọjà, ìyókù owó yóò jáde.",
    ],
    conceptsTitle: "Àwọn kókó mẹ́ta tó ṣe pàtàkì",
    concepts: [
      {
        title: "Ìpamọ́ Owó (Escrow)",
        body: "Àdéhùn Soroban lórí Stellar ló ń di owó olùrà mú, kì í ṣe olùrà tàbí HarvestLock. Owó kì í jáde àfi tí a bá parí ìfijiṣẹ́ àti ìjẹ́rìí ilé-ìkóhun-sí.",
      },
      {
        title: "Owó Ìṣáájú (Advances)",
        body: "Nígbà tí a bá ti àdéhùn pa, olùrà yóò fi owó ìṣáájú sílẹ̀. Ẹgbẹ́ yín lè gba ìpín kọ̀ọ̀kan nígbà tí àkókò rẹ̀ bá ṣí láti fi ṣètò kí ìkórè tó dé.",
      },
      {
        title: "Ìpín Àwọn Àgbẹ̀ (Member shares)",
        body: "Ẹgbẹ́ yín lè kọ ìpín àgbẹ̀ kọ̀ọ̀kan sílẹ̀ lórí blockchain nípa lílo àwọn kòòdù àṣírí (hashes) láì fi nọ́mbà fóònù tàbí ìdánimọ̀ síta.",
      },
    ],
    stepsTitle: "Àwọn ìgbésẹ̀ tí ẹ ó tẹ̀lé",
    steps: [
      "Ṣí àpamọ́wọ́ Freighter kí ẹ rí i pé ó wà lórí Stellar testnet.",
      "Ṣí ohun èlò HarvestLock fún ẹgbẹ́ kí ẹ so àpamọ́wọ́ ẹgbẹ́ yín pọ̀.",
      "Ṣàyẹ̀wò iye owó, àdéhùn ìfijiṣẹ́, àkókò ìparí (ní UTC), àti àdírẹ́sì àpamọ́wọ́ kí ẹ tó fọwọ́ sí i.",
      "Fọwọ́ sí ìṣe nínú Freighter nígbà tí ó bá béèrè. Àwọn ìṣe tó nílò ẹni méjì tàbí jù bẹ́ẹ̀ lọ nílò kí olúkúlùkù fọwọ́ sí i láti inú àpamọ́wọ́ tirẹ̀.",
      "Padà sí HarvestLock láti wo ipò àdéhùn kí ẹ sì gba owó ìṣáájú nígbà tí àkókò bá tó.",
    ],
    safetyTitle: "Pa àpamọ́wọ́ yín mọ́",
    safetyPoints: [
      "Ẹ lo àpamọ́wọ́ tí ẹgbẹ́ yín ń ṣàkóso kí ẹ sì tẹ̀lé ìlànà ìfọwọ́sí ẹgbẹ́ yín.",
      "Ẹ má ṣe pín ọ̀rọ̀ ìpadàbọ̀ (recovery phrase), private key, tàbí ọ̀rọ̀ aṣínà pẹ̀lú ẹnikẹ́ni.",
      "Ìfọwọ́sí àpamọ́wọ́ kì í rọrùn láti yí padà nígbà tí a bá ti kọ ọ́ sílẹ̀—ẹ ṣàyẹ̀wò dáadáa kí ẹ tó tẹ̀síwájú.",
    ],
    testnetNote:
      "HarvestLock ń ṣiṣẹ́ lórí Stellar testnet lọ́wọ́lọ́wọ́ fún ìkẹ́kọ̀ọ́ àti ìdánwò. Owó testnet kò ní iye owó gidi.",
  },
  ig: {
    lang: "ig",
    nativeName: "Igbo",
    pageTitle: "Ntuziaka Ndị Ọrụ Ugbo — HarvestLock",
    eyebrow: "Ntuziaka dị mfe maka otu ndị ọrụ ugbo",
    heading: "Otu HarvestLock si arụ ọrụ maka otu unu",
    lede: "Nkọwa dị mfe gbasara nkwekọrịta ihe ubi tupu owuwe ihe ubi, nchekwa ego (escrow), ego mbụ, na oke nke onye ọrụ ugbo ọ bụla.",
    backLabel: "HarvestLock",
    languageSwitcherLabel: "Họrọ asụsụ",
    walkthroughTitle: "Ntuziaka olu",
    walkthroughIntro:
      "Gee nkenke nkọwa n'asụsụ dị mfe gbasara otu nkwekọrịta si aga site na mmalite ruo mgbe e bugara ihe ubi.",
    audioSrc: "/audio/cooperatives-ig.mp3",
    audioLabel: "Kpọọ ntuziaka olu Igbo",
    audioPendingNote:
      "A na-eche ndekọ olu na nyocha nke onye na-asụ Igbo nke ọma. Gụọ ederede ntuziaka n'okpuru.",
    transcriptTitle: "Ederede ntuziaka olu",
    transcriptLines: [
      "1. Unu na onye na-azụ ahịa ga-ekwekọrịta n'ọnụọgụgụ ihe ubi, ọnụahịa, na ụbọchị nnyefe tupu owuwe ihe ubi.",
      "2. Onye na-azụ ahịa ga-etinye ego nchekwa n'ime nkwekọrịta escrow Soroban—ọ dịghị onye nwere ike ịgbanwe iwu ahụ naanị ya.",
      "3. Otu unu nwere ike ịnakọta ego mbụ (advances) tupu owuwe ihe ubi ma dekọọ oke nke onye ọrụ ugbo ọ bụla.",
      "4. Ozugbo ụlọ nkwakọba ihe nọọrọ onwe ya kwadoro nnyefe na ọkwa ihe ubi, a ga-ahapụ ego fọdụrụ.",
    ],
    conceptsTitle: "Ihe atọ dị mkpa ịmara",
    concepts: [
      {
        title: "Nchekwa Ego (Escrow)",
        body: "Nkwekọrịta Soroban dị na Stellar na-ejide ego onye na-azụ ahịa, ọ bụghị onye na-azụ ahịa ma ọ bụ HarvestLock. A na-ahapụ ego naanị mgbe e mezuru usoro nnyefe na nkwenye ụlọ nkwakọba ihe.",
      },
      {
        title: "Ego Mbụ (Advances)",
        body: "Mgbe e mechiri nkwekọrịta, onye na-azụ ahịa na-etinye ego mbụ. Otu unu nwere ike ịnakọta nke ọ bụla mgbe oge ya ruru iji kwụọ ụgwọ tupu owuwe ihe ubi.",
      },
      {
        title: "Oke Ndị Otu (Member shares)",
        body: "Otu unu na-edekọ oke nke onye ọrụ ugbo ọ bụla na blockchain site na iji koodu nzuzo (hashes) n'etinyeghị nọmba ekwentị ma ọ bụ aha n'ihu ọha.",
      },
    ],
    stepsTitle: "Nzọụkwụ unu ga-eso",
    steps: [
      "Mepee obere akpa Freighter ma hụ na ọ dị na Stellar testnet.",
      "Mepee ngwa HarvestLock nke otu unu ma jikọọ obere akpa otu unu.",
      "Nyochaa ego, usoro nnyefe, oge njedebe (na UTC), na adreesị obere akpa tupu unu akwado.",
      "Kwado omume na Freighter mgbe a rịọrọ unu. Omume chọrọ ihe karịrị otu onye chọrọ ka onye ọ bụla bịanye aka site n'obere akpa nke ya.",
      "Laghachi na HarvestLock iji lelee ọnọdụ nkwekọrịta ma nakọta ego mbụ mgbe oge ruru.",
    ],
    safetyTitle: "Chekwaa obere akpa unu",
    safetyPoints: [
      "Jiri obere akpa nke otu unu na-achịkwa ma soro usoro nkwado nke otu unu.",
      "Enyela onye ọ bụla okwu nzuzo (recovery phrase), private key, ma ọ bụ paswọọdụ obere akpa unu.",
      "Ozugbo e dekọrọ nkwado obere akpa, ọ naghị adị mfe ịlaghachi azụ—lelee nkọwa niile nke ọma tupu ị kwado.",
    ],
    testnetNote:
      "HarvestLock na-arụ ọrụ na Stellar testnet ugbu a maka mmụta na nnwale. Ego testnet enweghị uru ego n'ezie.",
  },
};
