// Lists for the scam score (mailScamCore.ts). All written for this app: names
// and domains that are plain public facts, plus our own short lists of link
// shorteners, risky file types and public-suffix endings. Nothing here is copied
// from a block list.

// One brand per line: "Name | its real domains". A sender that uses the name,
// or a lookalike of the domain, without being one of these is flagged.
const BRAND_LINES = `
PayPal | paypal.com paypal.me paypal-communication.com
Microsoft | microsoft.com live.com outlook.com hotmail.com office.com office365.com microsoftonline.com msn.com xbox.com skype.com windows.com
Apple | apple.com icloud.com me.com itunes.com
Google | google.com gmail.com googlemail.com youtube.com goo.gl
Amazon | amazon.com amazon.co.uk amazon.de amazon.fr amazon.ca amazon.com.au amazon.in amazon.es amazon.it amazon.co.jp amazonaws.com
Facebook | facebook.com facebookmail.com fb.com messenger.com
Instagram | instagram.com
Meta | meta.com
WhatsApp | whatsapp.com
Netflix | netflix.com
Spotify | spotify.com
Disney | disney.com disneyplus.com
Dropbox | dropbox.com
DocuSign | docusign.com docusign.net
Adobe | adobe.com
Zoom | zoom.us
Slack | slack.com
LinkedIn | linkedin.com
Twitter | twitter.com
X | x.com
TikTok | tiktok.com
Snapchat | snapchat.com
Pinterest | pinterest.com
Reddit | reddit.com
Discord | discord.com discordapp.com
Steam | steampowered.com steamcommunity.com
Epic Games | epicgames.com
Roblox | roblox.com
PlayStation | playstation.com sony.com
Nintendo | nintendo.com
Uber | uber.com
Airbnb | airbnb.com
Booking | booking.com
Expedia | expedia.com
eBay | ebay.com ebay.co.uk ebay.de
Etsy | etsy.com
Walmart | walmart.com
Target | target.com
Costco | costco.com
Best Buy | bestbuy.com
Home Depot | homedepot.com
IKEA | ikea.com
Alibaba | alibaba.com aliexpress.com
Shopify | shopify.com
Stripe | stripe.com
Square | squareup.com
Venmo | venmo.com
Cash App | cash.app
Zelle | zellepay.com
Wise | wise.com
Revolut | revolut.com
Coinbase | coinbase.com
Binance | binance.com
Kraken | kraken.com
Blockchain | blockchain.com
MetaMask | metamask.io
Ledger | ledger.com
Trezor | trezor.io
Robinhood | robinhood.com
Fidelity | fidelity.com
Charles Schwab | schwab.com
Vanguard | vanguard.com
Chase | chase.com jpmorganchase.com jpmorgan.com
Bank of America | bankofamerica.com
Wells Fargo | wellsfargo.com
Citibank | citi.com citibank.com
Capital One | capitalone.com
American Express | americanexpress.com aexp.com
Discover | discover.com
US Bank | usbank.com
PNC | pnc.com
Truist | truist.com
TD Bank | td.com tdbank.com
Barclays | barclays.co.uk barclays.com
HSBC | hsbc.com hsbc.co.uk
Lloyds | lloydsbank.com lloydsbank.co.uk
NatWest | natwest.com
Santander | santander.com santander.co.uk
Halifax | halifax.co.uk
Nationwide | nationwide.co.uk
Monzo | monzo.com
Starling | starlingbank.com
ING | ing.com ing.nl
Rabobank | rabobank.nl
Deutsche Bank | deutsche-bank.de db.com
Commerzbank | commerzbank.de
BNP Paribas | bnpparibas.com
Credit Agricole | credit-agricole.fr
Societe Generale | societegenerale.com societegenerale.fr
Royal Bank of Canada | rbc.com rbcroyalbank.com
Scotiabank | scotiabank.com
Commonwealth Bank | commbank.com.au
Westpac | westpac.com.au
ANZ | anz.com
Mastercard | mastercard.com
Visa | visa.com
Western Union | westernunion.com
MoneyGram | moneygram.com
Intuit | intuit.com
TurboTax | turbotax.com
QuickBooks | quickbooks.com
IRS | irs.gov
HMRC | hmrc.gov.uk
Social Security | ssa.gov
USPS | usps.com
UPS | ups.com
FedEx | fedex.com
DHL | dhl.com dhl.de
Royal Mail | royalmail.com
Canada Post | canadapost.ca
Australia Post | auspost.com.au
DPD | dpd.com dpd.co.uk
Evri | evri.com
Hermes | myhermes.co.uk
Maersk | maersk.com
AT&T | att.com
Verizon | verizon.com verizonwireless.com
T-Mobile | t-mobile.com
Comcast | comcast.com xfinity.com
Spectrum | spectrum.com charter.com
Vodafone | vodafone.com vodafone.co.uk
Orange | orange.com orange.fr
O2 | o2.co.uk
EE | ee.co.uk
Telstra | telstra.com telstra.com.au
Sky | sky.com
BT | bt.com
Virgin Media | virginmedia.com
Telekom | telekom.de telekom.com
GoDaddy | godaddy.com
Namecheap | namecheap.com
Cloudflare | cloudflare.com
Wix | wix.com
Squarespace | squarespace.com
WordPress | wordpress.com wordpress.org
GitHub | github.com
GitLab | gitlab.com
Atlassian | atlassian.com atlassian.net
Salesforce | salesforce.com
Oracle | oracle.com
IBM | ibm.com
Dell | dell.com
HP | hp.com
Lenovo | lenovo.com
Samsung | samsung.com
Huawei | huawei.com
Intel | intel.com
Nvidia | nvidia.com
Cisco | cisco.com
Norton | norton.com nortonlifelock.com
McAfee | mcafee.com
Avast | avast.com
Kaspersky | kaspersky.com
Malwarebytes | malwarebytes.com
Bitdefender | bitdefender.com
LastPass | lastpass.com
1Password | 1password.com
Dashlane | dashlane.com
Yahoo | yahoo.com yahoo.co.uk ymail.com
AOL | aol.com
Proton | proton.me protonmail.com
Zoho | zoho.com
Mailchimp | mailchimp.com
Calendly | calendly.com
Notion | notion.so
Trello | trello.com
Asana | asana.com
Canva | canva.com
OneDrive | onedrive.com
SharePoint | sharepoint.com
Webex | webex.com
GoToMeeting | gotomeeting.com
Okta | okta.com
Gusto | gusto.com
ADP | adp.com
Workday | workday.com
Indeed | indeed.com
Glassdoor | glassdoor.com
Upwork | upwork.com
Fiverr | fiverr.com
Medium | medium.com
Substack | substack.com
Patreon | patreon.com
Twitch | twitch.tv
Hulu | hulu.com
HBO Max | hbomax.com max.com
Prime Video | primevideo.com
Audible | audible.com
Kindle | kindle.com
Uber Eats | ubereats.com
DoorDash | doordash.com
Grubhub | grubhub.com
Deliveroo | deliveroo.co.uk
Just Eat | just-eat.co.uk justeat.com
Lyft | lyft.com
Tesco | tesco.com
Argos | argos.co.uk
Currys | currys.co.uk
John Lewis | johnlewis.com
Marks and Spencer | marksandspencer.com
Lidl | lidl.com lidl.de
Aldi | aldi.com aldi.us
Zalando | zalando.com
Temu | temu.com
Shein | shein.com
Nike | nike.com
Adidas | adidas.com
Booking Holdings | bookingholdings.com
Emirates | emirates.com
Lufthansa | lufthansa.com
Ryanair | ryanair.com
EasyJet | easyjet.com
British Airways | britishairways.com ba.com
Delta | delta.com
United Airlines | united.com
American Airlines | aa.com
Medicare | medicare.gov
Blue Cross | bcbs.com
UnitedHealthcare | uhc.com unitedhealthcare.com
Kaiser | kaiserpermanente.org
Gov.uk | gov.uk
`

export interface Brand {
  name: string
  keyword: string // lowercase name, for "display name says …"
  domains: string[]
  labels: string[] // the part before the ending: "paypal"
}

const labelOf = (domain: string): string => {
  const parts = domain.split('.')
  const second = new Set(['co', 'com', 'org', 'net', 'gov', 'ac'])
  return parts.length >= 3 && second.has(parts[parts.length - 2]) ? parts[parts.length - 3] : parts[parts.length - 2] ?? parts[0]
}

export const BRANDS: Brand[] = BRAND_LINES.split('\n')
  .map((l) => l.trim())
  .filter(Boolean)
  .map((l) => {
    const [name, rest] = l.split('|').map((s) => s.trim())
    const domains = rest.split(/\s+/)
    return { name, keyword: name.toLowerCase(), domains, labels: [...new Set(domains.map(labelOf))] }
  })

// Every real domain of every brand, and the sender domains that are plain mail services.
export const LEGIT_DOMAINS: Set<string> = new Set(BRANDS.flatMap((b) => b.domains))

export const FREE_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'yahoo.com', 'yahoo.co.uk', 'icloud.com', 'me.com', 'aol.com', 'proton.me',
  'protonmail.com', 'gmx.com', 'gmx.net', 'gmx.de', 'mail.com', 'yandex.com', 'yandex.ru', 'zoho.com', 'qq.com', '163.com', 'web.de', 'mail.ru', 'ymail.com', 'msn.com'
])

export const SHORTENERS = new Set([
  'bit.ly', 'bitly.com', 'tinyurl.com', 'goo.gl', 'ow.ly', 'is.gd', 'buff.ly', 'rebrand.ly', 'cutt.ly', 'tiny.cc', 'shorturl.at', 'rb.gy', 'bit.do', 't.ly',
  'v.gd', 'x.co', 'lnkd.in', 'adf.ly', 'bl.ink', 'soo.gd', 'clck.ru', 's.id', 'qr.ae', 'urlz.fr', 'shorte.st', 'trib.al', 'dlvr.it', 'snip.ly'
])

// Page-hosting and free-subdomain services where the part in front is anyone's:
// "paypal.github.io" belongs to whoever made it, so these count as endings.
export const HOSTING_SUFFIXES = new Set([
  'github.io', 'gitlab.io', 'netlify.app', 'vercel.app', 'pages.dev', 'workers.dev', 'herokuapp.com', 'blogspot.com', 'wordpress.com', 'weebly.com', 'wixsite.com',
  'web.app', 'firebaseapp.com', 'appspot.com', 'azurewebsites.net', 'cloudfront.net', 'amazonaws.com', 's3.amazonaws.com', 'repl.co', 'glitch.me', 'onrender.com',
  'fly.dev', 'surge.sh', 'ngrok.io', 'ngrok-free.app', 'trycloudflare.com', 'duckdns.org', 'no-ip.org', 'ddns.net', 'sharepoint.com', 'my.canva.site', 'carrd.co',
  'webflow.io', 'framer.app', 'myshopify.com', 'square.site', 'godaddysites.com', 'strikingly.com', 'jimdosite.com', 'notion.site', 'typeform.com', 'jotform.com',
  'forms.gle', 'sites.google.com', 'docs.google.com', 'storage.googleapis.com', 'r2.dev', 'dweb.link', 'ipfs.io', 'web3.storage'
])

// Two-part country endings (co.uk, com.au …): the registered name sits one label further left.
export const TWO_PART_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'net.uk', 'ac.uk', 'gov.uk', 'sch.uk', 'nhs.uk', 'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'co.nz', 'org.nz',
  'net.nz', 'govt.nz', 'co.za', 'org.za', 'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'co.kr', 'or.kr', 'co.in', 'net.in', 'org.in', 'gov.in', 'ac.in', 'com.br', 'net.br',
  'org.br', 'gov.br', 'com.mx', 'org.mx', 'gob.mx', 'com.ar', 'com.co', 'com.pe', 'com.ve', 'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'com.hk', 'org.hk', 'com.tw',
  'org.tw', 'com.sg', 'edu.sg', 'com.my', 'com.ph', 'com.vn', 'co.th', 'co.id', 'co.il', 'org.il', 'com.tr', 'org.tr', 'com.ua', 'com.pl', 'com.ru', 'com.eg',
  'com.sa', 'co.ke', 'co.tz', 'co.ug', 'com.ng', 'com.gh', 'com.pk', 'com.bd', 'com.lk', 'com.np', 'co.ae', 'com.es', 'com.pt', 'com.gr', 'com.de', 'com.fr', 'co.at',
  'or.at', 'co.hu', 'com.ro', 'com.cy', 'com.mt', 'co.ir', 'com.qa', 'com.kw', 'com.om', 'com.bh', 'com.jo', 'com.lb', 'org.ng', 'gov.ng', 'edu.ng'
])

// File types that run code or hide it.
export const RISKY_EXTENSIONS = new Set([
  'exe', 'scr', 'com', 'pif', 'bat', 'cmd', 'js', 'jse', 'vbs', 'vbe', 'wsf', 'wsh', 'ps1', 'psm1', 'msi', 'msp', 'lnk', 'hta', 'jar', 'iso', 'img', 'vhd', 'vhdx',
  'dll', 'cpl', 'reg', 'inf', 'scf', 'url', 'application', 'gadget', 'appx', 'msix', 'apk', 'dmg', 'pkg', 'sh', 'command', 'workflow', 'chm', 'ade', 'adp',
  'mde', 'mdb', 'ws', 'sys', 'drv', 'ocx', 'xll', 'wll', 'one', 'library-ms', 'search-ms'
])
// Web pages sent as files: classic for fake sign-in forms.
export const PAGE_EXTENSIONS = new Set(['html', 'htm', 'shtml', 'xhtml', 'svg', 'mht', 'mhtml', 'xht', 'hta'])
export const MACRO_EXTENSIONS = new Set(['docm', 'xlsm', 'pptm', 'dotm', 'xlam', 'xlsb', 'ppam', 'sldm', 'xls', 'doc', 'ppt'])
export const ARCHIVE_EXTENSIONS = new Set(['zip', 'rar', '7z', 'gz', 'tgz', 'tar', 'cab', 'ace', 'arj', 'z'])
// Harmless-looking last-but-one endings that a double extension hides behind.
export const DOCUMENT_EXTENSIONS = new Set(['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'rtf', 'jpg', 'jpeg', 'png', 'gif', 'mp3', 'mp4', 'csv', 'odt'])

// Words that make an email pushier. Each group counts once, however many of its phrases appear.
export interface PhraseGroup {
  id: string
  points: number
  label: string
  re: RegExp
}

export const PHRASE_GROUPS: PhraseGroup[] = [
  {
    id: 'urgent',
    points: 8,
    label: 'It pushes you to act fast',
    re: /\b(urgent(ly)?|immediate(ly)? action|act (now|immediately|fast)|right away|final (notice|warning|reminder)|last (chance|warning|notice)|within (the next )?(12|24|48|72) hours|expires? (today|tonight|soon|in \d+ (hours?|days?))|(respond|reply|verify|confirm|update|pay|log ?in) (immediately|now|today|asap)|before (it'?s|it is) too late|time[- ]sensitive)\b/i
  },
  {
    id: 'account-threat',
    points: 12,
    label: 'It warns that your account will be closed or has a problem',
    re: /\b(verify your (account|identity|email|information|details|payment|billing)|confirm your (account|identity|password|details|information)|(account|access|card|profile|mailbox) (has been|was|will be|is|is being) (suspended|locked|limited|disabled|restricted|closed|deactivated|compromised|put on hold)|unusual (sign.?in|activity|login)|suspicious (activity|login|sign.?in)|unauthori[sz]ed (access|transaction|login|charge)|(password|mailbox|account) (has )?(expired|will expire)|re-?activate your account|failure to (comply|respond|verify|update)|update your (billing|payment|account) (details|information))\b/i
  },
  {
    id: 'credentials',
    points: 14,
    label: 'It asks for a password, a PIN or card details',
    re: /\b((enter|provide|send|reply with|type) your (password|pin|passcode|login|card number|ssn|social security( number)?|bank (details|account)|security code)|log ?in (here )?to (confirm|verify|restore|secure|unlock|keep)|sign ?in (here )?to (confirm|verify|restore|secure|unlock|keep))\b/i
  },
  {
    id: 'payment-change',
    points: 14,
    label: 'It talks about new bank details or an unpaid invoice',
    re: /\b((new|updated|changed?|revised) (bank|banking|payment|account|wire|iban|remittance) (details|information|account|instructions|number)|change (of|in) (bank|banking) (details|account)|wire transfer|bank transfer (details|instructions)|please (remit|wire|transfer)|invoice (attached|overdue|is overdue|past due)|overdue (invoice|payment)|payment (is )?(overdue|past due|required|declined|failed)|outstanding (balance|invoice|payment))\b/i
  },
  {
    id: 'gift-crypto',
    points: 12,
    label: 'It asks for gift cards or cryptocurrency',
    re: /\b(gift ?cards?|itunes cards?|google play cards?|steam cards?|bitcoin|btc wallet|crypto(currency)? (wallet|payment|transfer)|usdt|(wallet|recovery) (seed|phrase)|seed phrase)\b/i
  },
  {
    id: 'prize',
    points: 10,
    label: 'It says you have won something or are owed money',
    re: /\b(you('ve| have) (won|been selected|been chosen)|claim your (prize|reward|refund|gift)|unclaimed (funds|money|prize|refund|package)|lottery|inheritance|(tax )?refund (is )?(pending|available|waiting|ready)|beneficiary|congratulations,? you)\b/i
  },
  {
    id: 'secrecy',
    points: 8,
    label: 'It asks you to keep this secret',
    re: /\b(keep this (confidential|secret|between us|private)|do not (tell|share|discuss)|don'?t (tell|share|discuss)|are you available\b[^.?!]{0,40}\b(task|favou?r|request)|i need a (quick )?favou?r)\b/i
  }
]

// Brand names that are also everyday words: matching them by name or by "nearly
// spelled like" would flag honest mail, so only an exact look-alike spelling counts.
export const AMBIGUOUS_BRANDS = new Set([
  'target', 'orange', 'sky', 'medium', 'max', 'discover', 'square', 'spectrum', 'delta', 'united', 'steam', 'slack', 'wise', 'discord', 'sky', 'one', 'teams',
  'canva', 'notion', 'trello', 'chase', 'zoom', 'square', 'virgin media', 'nationwide', 'halifax', 'starling', 'kraken', 'ledger', 'blockchain', 'indeed', 'workday',
  'x', 'o2', 'ee', 'bt', 'hp', 'ing', 'anz', 'ibm', 'aa', 'ba', 'sony', 'meta', 'evri', 'hermes', 'booking', 'gusto', 'okta', 'adp', 'irs', 'ssa'
])
