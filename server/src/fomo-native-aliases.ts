// Explicit native display-name → FOMO-handle identities from the maintained wallet list.
const FOMO_HANDLE_BY_NATIVE_NAME: Readonly<Record<string, string>> = {
  'midcurver | ăn 1m con ai': 'midcurver',
  'remus |. sped': 'remusofmars',
  'insentos | grand': 'insentos',
  'frank degod': 'frankdegods',
  '1aboc | conviction': '1aboc',
  bluntz: 'bluntz_capital',
  'bull_path | conviction': 'bull_path',
  'poorgoat | conviction': 'poorgoat_',
  'boosteryting | conviction': 'boosteryting',
  'đại ca aurelius0121': 'aurelius0121',
  dumbcrayoneater: 'dumbcrayoneater',
  'quanterty | grand': 'quanterty',
  'resellcalendar | sped': 'resellcalendar',
  'rowdy | fantom troupe': 'rowdy',
  cryptoolin: 'cryptoolin',
  nastyxminh: 'minhxdynasty',
  cryptoman: 'cryptotalkman',
  upnext: 'upnext',
  'theveeman | dabal': 'theveeman',
  'the solstic| cookhouse': 'the__solstice',
  navi: 'navi9000x',
  'ether_monk | cookhouse': 'ether_monk',
};

export function normalizeFomoIdentity(value: string): string {
  return value.trim().replace(/^@/, '').toLowerCase();
}

export function nativeNameFomoHandle(name: string): string | undefined {
  const key = normalizeFomoIdentity(name);
  return Object.hasOwn(FOMO_HANDLE_BY_NATIVE_NAME, key) ? FOMO_HANDLE_BY_NATIVE_NAME[key] : undefined;
}
