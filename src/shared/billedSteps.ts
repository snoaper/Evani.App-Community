// CEO mode's money block (OWN-13): the readings added after the second review of the owner's design (its M1 and S1),
// used only by src/shared/moneyGuard.ts, which runs only in CEO mode. Bypass with CEO mode off never reads them.
//
//   addresses   hosts and paths where a write spends whatever its body: payment processors and money movers, cloud
//               billing, registrars, paid advertising, GPU clouds, phone and SMS services, metered model APIs; and the
//               few addresses where even a plain GET buys (Namecheap's and Dynadot's command=, NameSilo's register)
//   shapes      a write to any host whose path or body has the shape of a purchase: a budget, bid, amount, price,
//               quantity, seats, GPUs, an instance or machine type, a paid plan or tier; register, purchase, order,
//               renew, checkout or subscribe in its path
//   commands    cloud and GPU command-line tools that start machines billed by the hour (RunPod, Vast.ai, Modal,
//               SkyPilot, EAS Build, codespaces, Fly, Railway, Heroku one-off dynos, cloud CLIs creating or growing
//               machines, clusters and databases), and gh api writes to GitHub's billed paths
//   files       infrastructure as code (terraform/tofu apply, pulumi up, cdk/sst/serverless/sam deploy, CloudFormation,
//               ARM/Bicep and Deployment Manager templates): its files are read for billed resource types, and a
//               folder or template that can't be read counts as spending (fail closed)
//
// Each reading only ever refuses: nothing here allows a step another check refused. It is a reader of text, so a
// determined way round it (a host it doesn't list with a body it doesn't recognise, obfuscated code) is a residual
// risk, named in docs/ceo-mode.md. Pure (no Electron): tests/ceoModeOwnerDesign.test.mjs checks it.

import { programOf } from './bypassGate'

// ---- Addresses ----

const host = (names: string) => new RegExp(`^https?:\\/\\/([^/?#\\s]*\\.)?(${names})(?=[:/?#]|$)`, 'i')
// A service's own subdomains (api., connect., files., a sandbox), not its docs, blog or help pages.
const apiHost = (names: string) =>
  new RegExp(`^https?:\\/\\/(?!(?:docs|www|support|status|blog|community|developers?|help|press|jobs|news|learn|academy|investors|brand)\\.)[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(${names})(?=[:/?#]|$)`, 'i')

// Payment processors, money movers, banks' and crypto exchanges' APIs: any write there counts as spending, whatever
// its body (the orchestrator's brief, 19 Nov: a payment processor's write is spending).
const PAY_HOST = apiHost(
  [
    'stripe\\.com', 'stripe\\.network', 'paypal\\.com', 'braintreegateway\\.com', 'braintree-api\\.com', 'squareup\\.com', 'squareupsandbox\\.com',
    'adyen\\.com', 'adyenpayments\\.com', 'paddle\\.com', 'lemonsqueezy\\.com', 'mollie\\.com', 'razorpay\\.com', 'checkout\\.com', 'coinbase\\.com',
    'gocardless\\.com', 'wise\\.com', 'transferwise\\.com', 'revolut\\.com', 'chargebee\\.com', 'recurly\\.com', 'fastspring\\.com', '2checkout\\.com',
    'authorize\\.net', 'payoneer\\.com', 'klarna\\.com', 'afterpay\\.com', 'clearpay\\.co\\.uk', 'mercadopago\\.com', 'paystack\\.co', 'flutterwave\\.com',
    'dwolla\\.com', 'plaid\\.com', 'moov\\.io', 'sumup\\.com', 'zettle\\.com', 'izettle\\.com', 'polar\\.sh', 'gumroad\\.com', 'worldpay\\.com',
    'xendit\\.co', 'paymongo\\.com', 'midtrans\\.com', 'omise\\.co', 'mangopay\\.com', 'monzo\\.com', 'starlingbank\\.com', 'mercury\\.com', 'brex\\.com',
    'binance\\.com', 'kraken\\.com', 'bitpay\\.com', 'bitstamp\\.net', 'payfast\\.co\\.za', 'paysafe\\.com', 'skrill\\.com', 'bluesnap\\.com', 'rapyd\\.net',
    'airwallex\\.com', 'payu\\.com', 'cashfree\\.com', 'opennode\\.com', 'nowpayments\\.io', 'btcpayserver\\.org'
  ].join('|')
)

// Cloud and service billing: budgets, plans, add-ons, seats, codespaces, credit grants, registrars, Workers AI.
const BILLING_API =
  /^https?:\/\/(cloudbilling\.googleapis\.com|billingbudgets\.googleapis\.com|cloudcommerceprocurement\.googleapis\.com|consumerprocurement\.googleapis\.com|budgets\.amazonaws\.com|([^/?#\s]*\.)?billing[^/?#\s]*\.amazonaws\.com|savingsplans\.amazonaws\.com|([^/?#\s]*\.)?marketplace[^/?#\s]*\.amazonaws\.com|route53domains\.[^/?#\s]+\.amazonaws\.com|management\.azure\.com\/[^?#\s]*\/providers\/Microsoft\.(Billing|Consumption|Capacity|Subscription|Commerce|CostManagement|Marketplace|MarketplaceOrdering|Reservations|SaaS)\b|api\.digitalocean\.com\/v2\/customers\/|api\.heroku\.com\/(account\/(invoices|credits|payment)|apps\/[^/?#\s]+\/(addons|formation))|api\.github\.com\/[^?#\s]*(\/billing\b|\/copilot\/billing|\/codespaces\b|\/actions\/hosted-runners|sponsorships?|marketplace)|api\.openai\.com\/v1\/organization\/(credit|billing|invoices)|api\.vercel\.com\/[^?#\s]*\b(billing|plan|upgrade|buy)\b|api\.netlify\.com\/api\/v1\/[^?#\s]*\b(billing|subscription|plan)\b|api\.supabase\.com\/v1\/[^?#\s]*\b(billing|addons|subscription)\b|api\.cloudflare\.com\/client\/v4\/[^?#\s]*\/(billing|subscriptions?|registrar|ai\/run)\b|gateway\.ai\.cloudflare\.com\/|domains\.googleapis\.com\/[^?#\s]*registrations:(register|transfer|renew)|api\.dnsimple\.com\/v2\/[^?#\s]*\/registrar\/|(api|domains)\.gandi\.net\/(v\d+\/)?(domain\/(domains|transfers)|billing|shop)|[^/?#\s]*\.ovh\.(com|net|ca)\/[^?#\s]*\/order\/|api\.porkbun\.com\/|porkbun\.com\/api\/)/i

// Paid advertising: a write creates or changes campaigns, budgets and bids.
const AD_API =
  /^https?:\/\/(googleads\.googleapis\.com|adwords\.google\.com|graph\.facebook\.com\/[^?#\s]*\b(act_\d+|adsets?|ads|campaigns?|adcreatives)\b|ads-api\.(x|twitter)\.com|adsapi\.snapchat\.com|business-api\.tiktok\.com|ads\.tiktok\.com|api\.linkedin\.com\/(rest|v2)\/(ad\w*|sponsored\w*)|ads-api\.reddit\.com|ads\.reddit\.com\/api|api\.pinterest\.com\/v\d+\/ad_accounts|([^/?#\s]*\.)?api\.bingads\.microsoft\.com|bingads\.microsoft\.com|advertising-api(-eu|-fe)?\.amazon\.com|api\.taboola\.com|api\.outbrain\.com|api\.criteo\.com|api-ads\.spotify\.com)/i

// GPU clouds and paid inference hosts: a write starts a machine or a billed run.
const GPU_API =
  /^https?:\/\/(([^/?#\s]*\.)?runpod\.(io|ai)|([^/?#\s]*\.)?vast\.ai\/api|cloud\.lambdalabs\.com\/api|cloud\.lambda\.ai\/api|api\.lambda\.ai|api\.paperspace\.(io|com)|api\.modal\.com|([^/?#\s]*\.)?coreweave\.com\/api|api\.genesiscloud\.com|([^/?#\s]*\.)?tensordock\.com\/api|api\.fluidstack\.io|infrahub-api\.nexgencloud\.com|api\.crusoecloud\.com|api\.salad\.com|api\.brev\.dev|api\.baseten\.co|model-[^/?#\s]+\.api\.baseten\.co|api\.fireworks\.ai|api\.deepinfra\.com|api\.lepton\.ai|api\.beam\.cloud|api\.cerebrium\.ai|api\.novita\.ai|api\.hyperbolic\.xyz|api\.sambanova\.ai|api\.cerebras\.ai|api-inference\.huggingface\.co|router\.huggingface\.co|[^/?#\s]+\.endpoints\.huggingface\.cloud|api\.endpoints\.huggingface\.cloud|huggingface\.co\/api\/(spaces\/[^?#\s]+\/(hardware|sleeptime)|inference-endpoints))/i

// Phone and SMS services: a write sends a billed message or call, or buys a number.
const PHONE_API = host(
  ['twilio\\.com', 'nexmo\\.com', 'vonage\\.com', 'telnyx\\.com', 'messagebird\\.com', 'bird\\.com', 'plivo\\.com', 'sinch\\.com', 'bandwidth\\.com', 'infobip\\.com', 'clicksend\\.com', 'textmagic\\.com', 'bulksms\\.com', 'esendex\\.com', 'txtlocal\\.com', '46elks\\.com', 'messente\\.com', 'telesign\\.com'].join('|')
)

// Metered model and media APIs beyond the money block's own list (moneyGuard.ts METERED_API): Workers AI, Bedrock,
// Azure OpenAI and AI services, Google's speech, vision and translation, and other paid per-use model hosts.
const METERED_MORE =
  /^https?:\/\/(api\.cloudflare\.com\/client\/v4\/accounts\/[^/?#\s]+\/ai\/run|bedrock(-runtime|-agent-runtime|-agent)?\.[^/?#\s]+\.amazonaws\.com|[^/?#\s]+\.openai\.azure\.com|[^/?#\s]+\.cognitiveservices\.azure\.com|[^/?#\s]+\.services\.ai\.azure\.com|[^/?#\s]+\.inference\.ai\.azure\.com|(texttospeech|speech|vision|translation|translate|language|videointelligence|documentai|[^/?#\s]*-documentai)\.googleapis\.com|api\.ai21\.com|api\.voyageai\.com|api\.jina\.ai|api\.writer\.com|api\.reka\.ai|(cloud\.)?leonardo\.ai\/api|api\.leonardo\.ai|api\.pika\.art|api\.synthesia\.io|tavusapi\.com|api\.tavus\.io|api\.hume\.ai|api\.play\.ht|api\.cartesia\.ai|api\.rev\.ai|asr\.api\.speechmatics\.com|api\.gladia\.io|api\.aimlapi\.com|api\.kie\.ai|api\.piapi\.ai|api\.segmind\.com|api\.wavespeed\.ai|api\.moonshot\.(cn|ai)|dashscope(-intl)?\.aliyuncs\.com|open\.bigmodel\.cn|api\.siliconflow\.(cn|com)|ark\.[^/?#\s]+\.volces\.com|api\.anyscale\.com|api\.openai\.com\/v1\/)/i

/** A host or path where a write spends money whatever its body (CEO mode only). */
// Cloud APIs' create calls for resources billed by the hour (the third review's S2): a write to the collection makes
// one (POST .../instances, PUT an Azure virtual machine): Compute Engine machines, disks, static addresses and
// reservations, GKE clusters and node pools, Cloud SQL, Memorystore, Filestore, Spanner, AlloyDB, TPUs, Vertex AI jobs
// and endpoints, Dataproc and Composer; Azure's machines, scale sets, AKS, databases, caches, App Service plans, gateways
// and public IP addresses.
const CLOUD_CREATE_API =
  /^https?:\/\/((compute\.googleapis\.com\/compute\/(v1|beta|alpha)\/projects\/[^/?#\s]+\/(zones|regions|global)\/([^/?#\s]+\/)?(instances|instanceGroupManagers|reservations|addresses|disks|instanceTemplates|commitments|routers|forwardingRules|machineImages)(\/bulkInsert)?|container\.googleapis\.com\/v1(beta1)?\/projects\/[^/?#\s]+\/(locations|zones)\/[^/?#\s]+\/clusters(\/[^/?#\s]+\/nodePools)?|sqladmin\.googleapis\.com\/(v1|v1beta4|sql\/v1beta4)\/projects\/[^/?#\s]+\/instances|(redis|memcache|file|tpu|alloydb|spanner|bigtableadmin|dataproc|composer|notebooks|workstations|netapp|vmwareengine|baremetalsolution|looker|datafusion|metastore)\.googleapis\.com\/[^?#\s]*\/(instances|clusters|nodes|environments|workstationClusters|storagePools|privateClouds|queuedResources|tpus?)|([a-z0-9-]+-)?aiplatform\.googleapis\.com\/[^?#\s]*\/(customJobs|hyperparameterTuningJobs|trainingPipelines|batchPredictionJobs|endpoints(\/[^/?#\s]+:deployModel)?|persistentResources|notebookRuntimes))(\?|#|$)|management\.azure\.com\/[^?#\s]*\/providers\/Microsoft\.(Compute\/(virtualMachines|virtualMachineScaleSets|disks|dedicatedHosts|capacityReservationGroups)|ContainerService\/managedClusters|ContainerInstance\/containerGroups|Sql\/servers|DBforPostgreSQL\/(flexibleServers|servers)|DBforMySQL\/(flexibleServers|servers)|DocumentDB\/databaseAccounts|Cache\/(redis|redisEnterprise)|Web\/serverfarms|App\/containerApps|Network\/(natGateways|applicationGateways|azureFirewalls|virtualNetworkGateways|publicIPAddresses|bastionHosts|loadBalancers|expressRouteCircuits|vpnGateways)|MachineLearningServices\/workspaces\/[^/?#\s]+\/(computes|onlineEndpoints)|Synapse\/workspaces|Databricks\/workspaces|HDInsight\/clusters|Search\/searchServices|SignalRService\/signalR|ServiceBus\/namespaces|EventHub\/namespaces|Kusto\/clusters)\/[^/?#\s]+(\?|#|$))/i

export const billedAddress = (url: string): boolean => PAY_HOST.test(url) || BILLING_API.test(url) || AD_API.test(url) || GPU_API.test(url) || PHONE_API.test(url) || METERED_MORE.test(url) || CLOUD_CREATE_API.test(url)

// Addresses where any request buys, a GET included (these registrars take the purchase as query words).
const BUYS_ON_ANY_REQUEST =
  /^https?:\/\/(api(\.sandbox)?\.namecheap\.com\/xml\.response[^#\s]*\bcommand=namecheap\.domains\.(create|renew|reactivate|transfer\.create)|api\.dynadot\.com\/api\d*(\.(json|xml|html))?[^#\s]*\bcommand=(register|bulk_register|renew|transfer|buy\w*|order\w*|set_renew_option|add_funds)|(www\.)?namesilo\.com\/api(batch)?\/(registerDomain|registerDomainDrop|renewDomain|transferDomain|addAccountFunds)|([^/?#\s]*\.)?internet\.bs\/Domain\/(Create|Renew|Transfer\/Initiate))/i

/** An address whose request buys even without a writing method (a registrar's command in its query). */
export const buysOnAnyRequest = (url: string): boolean => BUYS_ON_ANY_REQUEST.test(url)

const LOCAL = /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|[^/:?#\s]*\.localhost|[^/:?#\s]*\.local)([:/?#]|$)/i
/** A page or API on this computer (writes there are the owner's own app). */
export const localAddress = (url: string): boolean => LOCAL.test(url)

// ---- Shapes: a write whose path or body looks like a purchase ----

const words = (s: string): string[] =>
  String(s ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)

// A body field that carries money or billed capacity: its name's words, and whether its value must hold a digit.
const MONEY_FIELD_WORDS = new Set(['budget', 'budgets', 'bid', 'bids', 'amount', 'amounts', 'micros', 'price', 'prices', 'quantity', 'qty', 'seat', 'seats', 'gpu', 'gpus', 'credit', 'credits'])
const PLAN_FIELD_WORDS = new Set(['plan', 'tier'])
const SIZE_FIELD = /(^|_)(instance_type|machine_type|vm_size|instance_class|instance_size|node_type|node_size|node_vm_size|accelerator_type|accelerator_count|droplet_size|server_type|gpu_type|gpu_type_id|flavor)(_|$)/
const FREE_VALUE = /^(free|free_?tier|hobby|none|null|nil|undefined|false|0|0\.0+|starter_?free|f1|free_plan)$/i

/** Why a field (its name and value as written) is a purchase's, or null. `code`: a plan or size counts only as a quoted value, not a variable. */
export function billedField(name: string, value: string, code = false): string | null {
  const w = words(name)
  if (!w.length) return null
  const rawValue = String(value ?? '').trim()
  const v = rawValue.replace(/^["'`]|["'`]$/g, '')
  if (!v || /^(\$\{?\w+\}?|\{|\[)$/.test(v)) return null
  const literal = !code || /^["'`]/.test(rawValue)
  const joined = w.join('_')
  if (SIZE_FIELD.test(joined)) return literal ? `a machine size (${clipName(name)})` : null
  if (w.some((x) => PLAN_FIELD_WORDS.has(x)) && w.length <= 3 && !w.some((x) => /^(name|description|title|text|notes?|steps?|summary)$/.test(x)))
    return !literal || FREE_VALUE.test(v) ? null : `a paid plan or tier (${clipName(name)})`
  if (w.some((x) => MONEY_FIELD_WORDS.has(x))) {
    if (!/\d/.test(v) || FREE_VALUE.test(v)) return null
    return `a budget, amount, price, quantity, seats or GPUs (${clipName(name)})`
  }
  return null
}
const clipName = (n: string) => (n.length > 40 ? `${n.slice(0, 39)}…` : n)

// key: value (JSON, a JS or Python object, GraphQL input), key => value (PHP, Ruby, Perl), and, in a command line,
// key=value (a form field, a query, a PowerShell hashtable). In code a bare `x = 5` is a variable, not a body.
const COLON_FIELD = /(?:^|[{,(;\s[])["']?([A-Za-z_][\w.-]*)["']?\s*(?::|=>)\s*("[^"\n]*"|'[^'\n]*'|[^\s,;&}\])'"]+)/g
const EQUALS_FIELD = /(?:^|[\s{;&?"'(@])([A-Za-z_][\w.\[\]-]*)=("[^"\n]*"|'[^'\n]*'|[^\s,;&}\])'"]+)/g
const QUOTED = /"([^"\n]*=[^"\n]*)"|'([^'\n]*=[^'\n]*)'|`([^`]*=[^`]*)`/g

/** Why a write's body has a purchase's shape, or null. `code`: the text is a program, not a command line. */
export function billingShapeWhy(text: string, code = false): string | null {
  const t = String(text ?? '').slice(0, 256 * 1024)
  if (!t) return null
  for (const m of t.matchAll(COLON_FIELD)) {
    const why = billedField(m[1] ?? '', m[2] ?? '', code)
    if (why) return `its body sets ${why}`
  }
  // Form fields: anywhere in a command line; in code only inside a quoted string ('amount=5000&currency=gbp').
  const forms = code ? [...t.matchAll(QUOTED)].map((m) => m[1] ?? m[2] ?? m[3] ?? '') : [t]
  for (const f of forms) {
    for (const m of f.matchAll(EQUALS_FIELD)) {
      const why = billedField(m[1] ?? '', m[2] ?? '')
      if (why) return `its body sets ${why}`
    }
    if (code) {
      const first = /^\s*([A-Za-z_][\w.\[\]-]*)=([^&\s]+)/.exec(f)
      const why = first ? billedField(first[1], first[2]) : null
      if (why) return `its body sets ${why}`
    }
  }
  return null
}

// Path words that buy: register (with a domain), purchase, order, renew, checkout, subscribe, billing, budgets, credits.
const BILL_PATH = /(^|_)(purchases?|buy|checkout|billing|budgets?|top_?ups?|recharge|add_?funds|credit_?grants?|credits|payments?|pay|charges?|orders?|subscribe|seats|renew\w*|registrar|register_?domains?|domains?_register\w*)(_|$)/

/**
 * Why a write to this address buys, read from its path, or null. A local page never does, and neither does a host whose
 * paths carry names people chose (NAMED_PATH_HOST: a repository's, a package's; their billing paths are listed in
 * billedAddress). The owner's own sites are read (the third review's S2).
 */
export function billingPathWhy(url: string): string | null {
  if (localAddress(url) || NAMED_PATH_HOST.test(url)) return null
  let path = ''
  let query = ''
  try {
    const u = new URL(url)
    path = u.pathname
    query = u.search
  } catch {
    path = String(url ?? '').replace(/^https?:\/\/[^/]*/i, '')
  }
  const snake = words(path).join('_')
  const m = BILL_PATH.exec(snake)
  if (m) {
    const w = m[2]
    // A token, lease or session renewal is not a purchase.
    if (/^renew/.test(w) && /(^|_)(token|tokens|lease|leases|session|sessions|oauth|auth|login|cert|certificate|certificates|lock|locks)(_|$)/.test(snake)) return null
    return `its address is a purchase step (${w})`
  }
  // register with a domain anywhere in the address (registerDomain, /domain/register, command=register&domain=).
  const all = words(`${path} ${query}`)
  if (all.includes('register') && all.some((x) => /^domains?$/.test(x))) return 'its address registers a domain'
  return null
}

// ---- Commands: cloud and GPU tools that start billed machines ----

const BILLED_NOUN =
  /^(instances?|instance-groups?|instance-templates?|tpus?|tpu-vm|reservations?|commitments?|nats?|forwarding-rules?|vms?|vmss|virtual-machines?|droplets?|servers?|bare-metals?|clusters?|node-pools?|nodepools?|nodegroups?|databases?|sql|postgres|postgresql|mysql|mariadb|flexible-server|redis|memcache|memorystore|cosmosdb|spanner|bigtable|alloydb|filestore|dataproc|dataflow|composer|batch|ai-platform|ml-engine|custom-jobs|hp-tuning-jobs|training-pipelines|workbench|notebooks|load-balancers?|lb|nat-gateway|application-gateway|vnet-gateway|vpn-gateway|firewall|aks|kubernetes|gke|volumes?|gpus?|machines?|container|plan|registry|ml|elastic-pool|synapse|hdinsight|batchai)$/
const CREATE_VERB = /^(create|launch|scale|resize|start|deploy-model|submit|run|restore|clone|grow|upgrade)$/
const SIZE_FLAG = /^--(sku|tier|machine-type|size|instance-type|vm-size|node-vm-size|node-count|num-nodes|min-nodes|max-nodes|min-count|max-count|replicas|accelerator|gpu|gpus|plan|instance-count|count|cpu|memory)(=|$)/
const SIZE_VERB = /^(update|set|patch|resize|scale|up|upgrade|change|modify|set-machine-type|set-size)$/
const CLOUD_CLIS = new Set(['gcloud', 'az', 'doctl', 'oci', 'ibmcloud', 'scw', 'exo', 'upctl', 'aliyun', 'linode-cli', 'linode', 'vultr-cli', 'vultr', 'hcloud'])

const positionalWords = (args: string[]): string[] => {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const w = args[i]
    if (w.startsWith('-')) {
      // A flag's value (--zone us-central1-a) is not a word of the command.
      if (!w.includes('=') && i + 1 < args.length && !args[i + 1].startsWith('-') && /^--?[a-z][\w-]*$/i.test(w) && !/^-(y|f|q|v)$/i.test(w) && !/^--(yes|force|quiet|verbose|async|wait|no-wait|local|json|detach|all|prod|production|dry-?run|help)$/i.test(w)) i++
      continue
    }
    out.push(w.toLowerCase())
  }
  return out
}

/** Why one command starts or grows paid machines, builds or seats through a cloud or GPU tool, or null. */
export function cliSpendWhy(argv: string[]): string | null {
  const name = programOf(argv[0] ?? '')
  const args = argv.slice(1)
  const flags = args.map((a) => a.toLowerCase())
  const pos = positionalWords(args)
  const [a = '', b = ''] = pos
  const raw = args.filter((w) => !w.startsWith('-')).map((w) => w.toLowerCase())
  const [ra = '', rb = ''] = raw
  if (name === 'runpodctl' && (/^(create|start|deploy)$/.test(ra) || (ra === 'project' && /^(deploy|dev)$/.test(rb)))) return 'it starts a paid GPU machine on RunPod'
  if (name === 'vastai' && /^(create|start|launch|rent)$/.test(ra)) return 'it rents a paid GPU machine on Vast.ai'
  if (name === 'modal' && /^(run|deploy|serve|launch|shell)$/.test(ra)) return 'it runs code on Modal’s paid cloud machines'
  if ((name === 'sky' || name === 'skypilot') && (/^(launch|start|exec)$/.test(ra) || (/^(jobs|spot)$/.test(ra) && rb === 'launch') || (ra === 'serve' && /^(up|update)$/.test(rb)))) return 'it starts paid cloud machines through SkyPilot'
  if (name === 'eas' && (/^(build|build:resign|workflow:run)$/.test(ra)) && !flags.includes('--local')) return 'it starts a paid cloud build on EAS'
  if (name === 'gh' && /^(codespace|cs)$/.test(ra) && /^(create|edit)$/.test(rb)) return 'it creates or resizes a GitHub codespace, which is billed by the hour'
  if (name === 'gh' && ra === 'api') return ghApiSpendWhy(args)
  if ((name === 'fly' || name === 'flyctl') && ra === 'deploy' && !flags.includes('--build-only')) return 'it deploys to Fly.io, whose machines are billed by the second'
  if ((name === 'fly' || name === 'flyctl') && ra === 'ips' && /^allocate-v4$/.test(rb) && !flags.includes('--shared')) return 'it allocates a paid IP address on Fly.io'
  if (name === 'railway' && /^(up|deploy|redeploy)$/.test(ra)) return 'it deploys to Railway, which bills by use'
  if (name === 'heroku' && /^(run|run:detached|run:inside)$/.test(ra)) return 'it starts a paid one-off dyno on Heroku'
  // The third review's S1: paid command-line tools whose REST and connector forms were already read.
  if (name === 'heroku' && (/^addons:(create|add|upgrade)$/.test(ra) || /^ps:(scale|resize|type)$/.test(ra))) return 'it adds or grows a paid Heroku add-on or dyno'
  if (name === 'twilio' && (/^phone-numbers:buy\b/.test(ra) || /^api:core:incoming-phone-numbers:(create|local:create|mobile:create|toll-free:create)$/.test(ra))) return 'it buys a phone number on Twilio'
  if (name === 'twilio' && /^api:[\w:.-]*(messages|calls|verifications|conversations?|faxes):create$/.test(ra)) return 'it sends a paid message or call through Twilio'
  if ((name === 'vonage' || name === 'nexmo') && (/^numbers?:buy$/.test(ra) || (/^numbers?$/.test(ra) && /^(buy|purchase)$/.test(rb)) || (/^(sms|message|messages|call|calls|voice)$/.test(ra) && /^(send|create|start)?$/.test(rb)))) return 'it buys a number or sends a paid message through Vonage'
  if (name === 'replicate' && (/^(run|predict|train|stream)$/.test(ra) || (/^(prediction|predictions|training|trainings|deployments?|models?)$/.test(ra) && /^(create|run|update)$/.test(rb)))) return 'it runs a paid model on Replicate'
  if (name === 'openai' && ra === 'api' && !/\.(list|retrieve|get|delete|cancel)$/.test(rb)) return 'it calls a paid OpenAI API'
  if (name === 'gcloud' || name === 'az') {
    // A minimum of always-on instances (Cloud Run, Functions, App Engine, Container Apps) is billed around the clock.
    const min = args.findIndex((w) => /^--min-(instances|replicas)(=|$)/.test(w))
    if (min >= 0) {
      const v = args[min].includes('=') ? args[min].split('=')[1] : (args[min + 1] ?? '')
      if (/^\d+$/.test(v) && Number(v) > 0) return `it keeps ${v} paid instances running all the time (${args[min].split('=')[0]})`
    }
  }
  if (name === 'supabase' && ((ra === 'projects' && rb === 'create' && args.some((w) => /^--size(=|$)/.test(w)) && !/^(nano|micro)$/i.test(flagValue(args, '--size'))) || (ra === 'branches' && rb === 'create'))) return 'it creates paid Supabase compute (a larger project or a preview branch)'
  if (name === 'render' && /^(services?|databases?|postgres|redis|keyvalue|disks?)$/.test(ra) && /^(create|update|scale)$/.test(rb) && args.some((w) => /^--(plan|instance-type|num-instances)(=|$)/.test(w)) && !/^(free)$/i.test(flagValue(args, '--plan'))) return 'it creates or grows a paid Render service'
  if (name === 'netlify' && ra === 'api' && /\b(plan|billing|subscription|addon|add_on)\b/i.test(args.join(' '))) return 'it changes a paid Netlify plan or add-on'
  // A registrar's own command-line tool buying, renewing or moving a domain (gandi domain create; the fourth review's S3).
  if (/^(gandi|namecheap|porkbun|dynadot|namesilo|godaddy|namecom|hover|ovh)$/.test(name) && /^domains?$/.test(ra) && /^(create|register|buy|purchase|renew|transfer|transfer-in|order)$/.test(rb)) return `it buys, renews or moves a domain through ${name}`
  if (name === 'gandi' && /^(certificate|certificates|mailbox|forward|webredir|linkedmailbox)$/.test(ra) && /^(create|renew|update)$/.test(rb)) return 'it buys or renews a paid Gandi product'
  if (name === 'vercel' && /^(domains?|domain)$/.test(ra) && /^(buy|transfer-in)$/.test(rb)) return 'it buys or moves a domain through Vercel'
  if (name === 'aws') {
    const [svc = '', op = ''] = raw
    if (svc === 'ec2' && /^(allocate-address|allocate-hosts|purchase-\w+|request-spot-(instances|fleet)|create-(nat-gateway|fleet|capacity-reservation|vpn-connection|transit-gateway|client-vpn-endpoint|verified-access-instance)|modify-instance-attribute)$/.test(op) && !(op === 'modify-instance-attribute' && !args.some((w) => /^--instance-type(=|$)/.test(w)))) return `it starts or reserves paid AWS capacity (ec2 ${op})`
    if (/^(ecs)$/.test(svc) && /^(run-task|create-service|start-task|update-service)$/.test(op) && (op !== 'update-service' || args.some((w) => /^--desired-count(=|$)/.test(w)))) return `it runs paid containers on AWS (ecs ${op})`
    if (/^(batch|sagemaker|emr|gamelift|lightsail|elasticache|memorydb|redshift|redshift-serverless|opensearch|es|kafka|mq|docdb|neptune|eks|apprunner|elasticbeanstalk|workspaces|appstream|mediaconvert|medialive|transcribe|polly|rekognition|textract|comprehend|translate|bedrock|bedrock-runtime|personalize|forecast|kendra|lex|lexv2-runtime)$/.test(svc) && /^(submit-job|create-\w+|start-\w+|run-\w+|invoke-\w+|purchase-\w+|synthesize-speech|detect-\w+|analyze-\w+|translate-text|converse\w*|recognize-\w+|update-\w*(capacity|scaling|count|size)\w*)$/.test(op)) return `it starts paid AWS work (${svc} ${op})`
  }
  // A container that runs a paid tool (docker run stripe/stripe-cli charges create ...): its arguments are that tool's
  // command line (read by the caller as a command of its own: containerCommandOf).
  if (CLOUD_CLIS.has(name)) {
    if (name === 'doctl' && raw.includes('apps') && raw.includes('create')) return 'it creates a paid app on DigitalOcean'
    const verbs = pos.filter((w) => CREATE_VERB.test(w))
    const nouns = pos.filter((w) => BILLED_NOUN.test(w))
    // az's plan, container and ml, and doctl's registry, are billed only in their own groups.
    const realNouns = nouns.filter((w) => (w === 'plan' ? pos.includes('appservice') : w === 'container' ? name === 'az' : w === 'ml' ? name === 'az' : w === 'registry' ? name === 'doctl' : true))
    if (verbs.length && realNouns.length && !(verbs.every((v) => v === 'run') && !realNouns.some((n) => /^(dataflow|batch|container)$/.test(n)))) return `it creates or starts paid cloud resources (${name} ${realNouns[0]} ${verbs[0]})`
    const size = args.find((w) => SIZE_FLAG.test(w))
    if (size && pos.some((w) => SIZE_VERB.test(w))) {
      const i = args.indexOf(size)
      const v = size.includes('=') ? size.split('=').slice(1).join('=') : (args[i + 1] ?? '')
      if (!FREE_VALUE.test(v.trim())) return `it changes the size or plan of a paid cloud service (${size.split('=')[0]})`
    }
  }
  return null
}

// A flag's value (--size large, --size=large), or ''.
function flagValue(args: string[], flag: string): string {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) return args[i + 1] ?? ''
    if (args[i].startsWith(`${flag}=`)) return args[i].slice(flag.length + 1)
  }
  return ''
}

// Images of paid tools' own command-line programs, by the program they run (stripe/stripe-cli -> stripe).
const TOOL_IMAGES: readonly [RegExp, string][] = [
  [/^(docker\.io\/)?stripe\/stripe-cli(:[\w.-]+)?$/i, 'stripe'],
  [/^(docker\.io\/)?twilio\/twilio-cli(:[\w.-]+)?$/i, 'twilio'],
  [/^(gcr\.io\/google\.com\/cloudsdktool\/|google\/)(google-)?cloud-sdk(:[\w.-]+)?$/i, 'gcloud'],
  [/^(docker\.io\/|public\.ecr\.aws\/)?amazon\/aws-cli(:[\w.-]+)?$|^(docker\.io\/)?(amazon|aws)\/aws-cli(:[\w.-]+)?$/i, 'aws'],
  [/^(mcr\.microsoft\.com\/)?azure-cli(:[\w.-]+)?$/i, 'az'],
  [/^(docker\.io\/)?(hashicorp\/terraform|pulumi\/pulumi)(:[\w.-]+)?$/i, ''],
  [/^(docker\.io\/)?flyio\/flyctl(:[\w.-]+)?$/i, 'flyctl'],
  [/^(docker\.io\/)?digitalocean\/doctl(:[\w.-]+)?$/i, 'doctl']
]
// docker/podman run's flags that take a value (so the image is found after them).
const RUN_VALUE_FLAGS = /^(-e|--env|--env-file|-v|--volume|-w|--workdir|-p|--publish|--name|--network|--net|-u|--user|--entrypoint|--mount|-l|--label|--platform|--pull|--cpus|-m|--memory|--add-host|--hostname|-h|--restart|--gpus|--device|--ipc|--pid|--cidfile|--log-driver|--log-opt|--runtime|--shm-size|--ulimit|--security-opt|--cap-add|--cap-drop|--dns|--tmpfs|--stop-signal|--stop-timeout|--health-cmd|--label-file)$/

/**
 * The command line a container runs, as the program its image is for (docker run --rm -e STRIPE_API_KEY stripe/stripe-cli
 * charges create ...: stripe charges create ...), or null. Its paid steps are then read like the tool's own (the third
 * review's S1). An image that isn't a known tool's: its command words as they are (docker run alpine stripe ...).
 */
export function containerCommandOf(argv: string[]): string[] | null {
  const name = programOf(argv[0] ?? '')
  if (!/^(docker|podman|nerdctl)$/.test(name)) return null
  let i = 1
  if (argv[i] === 'container') i++
  if (!/^(run|create)$/.test(argv[i] ?? '')) return null
  i++
  let entry: string | undefined
  for (; i < argv.length; i++) {
    const w = argv[i]
    if (!w.startsWith('-')) break
    if (/^--entrypoint=/.test(w)) entry = w.split('=')[1]
    if (RUN_VALUE_FLAGS.test(w)) {
      if (w === '--entrypoint') entry = argv[i + 1]
      i++
    }
  }
  const image = argv[i] ?? ''
  if (!image) return null
  const rest = argv.slice(i + 1)
  const tool = TOOL_IMAGES.find(([re]) => re.test(image))
  if (entry) return [entry, ...rest]
  if (tool && tool[1]) return [tool[1], ...rest]
  return rest.length ? rest : null
}

/**
 * The command lines a command runs inside it (the fourth review's S3), each read by the caller like a command of its
 * own: xargs's command (with the words echoed into it: `piped`), find's -exec / -execdir / -ok and fd's -x / --exec, a
 * git alias that runs a shell command (git -c alias.x='!cmd' x, git config alias.x '!cmd'), docker / podman exec's and
 * kubectl exec's command, kubectl run's image as its tool (stripe/stripe-cli -> stripe) and an ssh host's command.
 */
export function nestedCommandsOf(argv: string[], piped?: string): string[] {
  const out: string[] = []
  try {
    const name = programOf(argv[0] ?? '')
    const args = argv.slice(1)
    if (name === 'xargs') {
      let i = 0
      while (i < args.length && args[i].startsWith('-')) i += /^(-I|-i|-n|-P|-d|-L|-l|-s|-a|-E|-e|--max-args|--max-procs|--delimiter|--arg-file|--replace|--max-lines|--eof|--max-chars)$/.test(args[i]) ? 2 : 1
      const cmd = args.slice(i)
      if (cmd.length) out.push([...cmd, ...(piped ? [piped] : [])].join(' '))
    }
    if (/^(find|fd|fdfind|gfind)$/.test(name)) {
      for (let i = 0; i < args.length; i++) {
        if (!/^-(exec|execdir|ok|okdir)$/.test(args[i]) && !(name !== 'find' && name !== 'gfind' && /^(-x|--exec|-X|--exec-batch)$/.test(args[i]))) continue
        let end = i + 1
        while (end < args.length && !/^(\\?;|\+)$/.test(args[end])) end++
        const cmd = args.slice(i + 1, end).filter((w) => w !== '{}')
        if (cmd.length) out.push(cmd.join(' '))
        i = end
      }
    }
    if (name === 'git') {
      for (let i = 0; i < args.length; i++) {
        const w = args[i] === '-c' ? (args[i + 1] ?? '') : args[i].startsWith('-c') && args[i].length > 2 ? args[i].slice(2) : ''
        const m = /^alias\.[\w.-]+\s*=\s*!(.+)$/s.exec(w)
        if (m) out.push(m[1])
      }
      const at = args.indexOf('config')
      if (at >= 0) {
        const rest = args.slice(at + 1).filter((w) => !w.startsWith('-'))
        for (let i = 0; i + 1 < rest.length; i++) if (/^alias\.[\w.-]+$/.test(rest[i]) && rest[i + 1].startsWith('!')) out.push(rest[i + 1].slice(1))
      }
    }
    if (/^(docker|podman|nerdctl)$/.test(name)) {
      let i = 0
      if (args[i] === 'container') i++
      if (args[i] === 'compose') i++
      if (/^(exec|run)$/.test(args[i] ?? '') && (args[i] === 'exec' || args[i - 1] === 'compose')) {
        i++
        while (i < args.length && args[i].startsWith('-')) i += /^(-e|--env|--env-file|-u|--user|-w|--workdir|--detach-keys|--index)$/.test(args[i]) ? 2 : 1
        const cmd = args.slice(i + 1)
        if (cmd.length) out.push(cmd.join(' '))
      }
    }
    if (name === 'docker-compose' && /^(exec|run)$/.test(args[0] ?? '')) {
      let i = 1
      while (i < args.length && args[i].startsWith('-')) i += /^(-e|--env|-u|--user|-w|--workdir|--index)$/.test(args[i]) ? 2 : 1
      const cmd = args.slice(i + 1)
      if (cmd.length) out.push(cmd.join(' '))
    }
    if (name === 'kubectl' || name === 'oc') {
      const dd = args.indexOf('--')
      const sub = args.find((a) => !a.startsWith('-'))
      const rest = dd >= 0 ? args.slice(dd + 1) : []
      if ((sub === 'exec' || sub === 'debug') && rest.length) out.push(rest.join(' '))
      if (sub === 'run' || sub === 'create') {
        const flag = args.findIndex((a) => a === '--image' || a.startsWith('--image='))
        const image = flag < 0 ? '' : args[flag].includes('=') ? args[flag].slice(args[flag].indexOf('=') + 1) : (args[flag + 1] ?? '')
        const tool = TOOL_IMAGES.find(([re]) => re.test(image))
        if (args.includes('--command') && rest.length) out.push(rest.join(' '))
        else if (tool && tool[1]) out.push([tool[1], ...rest].join(' '))
        else if (rest.length) out.push(rest.join(' '))
      }
    }
    if (name === 'ssh') {
      let i = 0
      while (i < args.length && args[i].startsWith('-')) i += /^-[bcDEeFIiJLlmOopQRSWw]$/.test(args[i]) ? 2 : 1
      const cmd = args.slice(i + 1)
      if (cmd.length) out.push(cmd.join(' '))
    }
  } catch {
    // An argument list it can't read gives what was found.
  }
  return out
}

/** gh api: a write to one of GitHub's billed paths (Copilot seats, codespaces, larger runners, billing, sponsors). */
export function ghApiSpendWhy(args: string[]): string | null {
  const writes =
    args.some((w, i) => /^(-X|--method)$/.test(w) && /^(POST|PUT|PATCH)$/i.test(args[i + 1] ?? '')) ||
    args.some((w) => /^(-X|--method=)(POST|PUT|PATCH)$/i.test(w)) ||
    args.some((w) => /^(-f|-F|--field|--raw-field|--input)$|^--(field|raw-field|input)=/.test(w))
  if (!writes) return null
  const rest = args.slice(args.findIndex((w) => w.toLowerCase() === 'api') + 1)
  const path = positionalWords(rest)[0] ?? ''
  if (!path || path === 'graphql') {
    const body = args.join(' ')
    return /\b(createSponsorship|createCodespace|updateEnterpriseCopilot|addSeats|purchase\w*|billing)\b/i.test(body) ? 'it buys seats, a plan or a codespace on GitHub' : null
  }
  return BILLING_API.test(`https://api.github.com/${path.replace(/^\/+/, '')}`) ? 'it buys seats, a plan or billed capacity on GitHub' : null
}

// ---- Files: infrastructure as code ----

export interface DirReader {
  cwd?: string
  projectPath?: string
  readFile?: (file: string) => string | undefined
  listDir?: (dir: string) => string[] | undefined
}

// Resource and class names that start something billed by the hour or the month: machines, GPUs, databases, caches,
// clusters, NAT gateways, load balancers, reserved capacity, registered domains.
const BILLED_ONE = new Set([
  'instance', 'instances', 'droplet', 'droplets', 'server', 'servers', 'cluster', 'clusters', 'nodegroup', 'nodegroups', 'database', 'databases',
  'postgres', 'postgresql', 'mysql', 'mariadb', 'redis', 'elasticache', 'memcache', 'memcached', 'cosmosdb', 'spanner', 'bigtable', 'alloydb',
  'opensearch', 'elasticsearch', 'redshift', 'sagemaker', 'notebook', 'notebooks', 'workbench', 'tpu', 'gpu', 'nat', 'lb', 'alb', 'elb', 'nlb', 'vpn',
  'firewall', 'eks', 'gke', 'aks', 'msk', 'kafka', 'broker', 'fsx', 'filestore', 'workspaces', 'reservation', 'reservations', 'reserved', 'registrar',
  'machine', 'machines', 'formation', 'addon', 'endpoint', 'host', 'fleet', 'spot', 'emr', 'dataproc', 'composer', 'apprunner', 'lightsail', 'neptune',
  'docdb', 'memorydb', 'dax', 'vm', 'vms', 'vmss', 'pod', 'pods', 'fargate', 'autoscaling', 'serverfarm', 'serverfarms', 'hdinsight', 'synapse'
])
const BILLED_TWO = new Set([
  'load_balancer', 'load_balancers', 'load_balancing', 'open_search', 'elasti_cache', 'virtual_machine', 'virtual_machines', 'scale_set', 'scale_sets',
  'node_pool', 'node_group', 'auto_scaling', 'savings_plan', 'dedicated_host', 'service_plan', 'app_service', 'ecs_service', 'ec2_service', 'app_runner',
  'registered_domain', 'domain_registration', 'bare_metal', 'transit_gateway', 'application_gateway', 'nat_gateway', 'router_nat', 'forwarding_rule',
  'cache_cluster', 'replication_group', 'document_db', 'memory_db', 'compute_environment', 'managed_clusters', 'nat_gateways', 'flexible_servers',
  'redis_cache', 'zone_subscription'
])
const NOT_BILLED_AFTER = new Set(['profile', 'profiles', 'role', 'roles', 'connect', 'policy', 'policies', 'attachment', 'association', 'permission', 'permissions'])

/** Whether a resource type or class name (aws_db_instance, AWS::EC2::NatGateway, ec2.Instance) is billed by the hour. */
export function billedType(name: string): boolean {
  const w = words(name)
  for (let i = 0; i < w.length; i++) {
    if (NOT_BILLED_AFTER.has(w[i + 1] ?? '')) continue
    if (BILLED_ONE.has(w[i])) return true
    if (i + 1 < w.length && !NOT_BILLED_AFTER.has(w[i + 2] ?? '') && BILLED_TWO.has(`${w[i]}_${w[i + 1]}`)) return true
  }
  return false
}

const PROVIDER_PREFIX = /^(aws|awscc|google|google_beta|azurerm|azapi|digitalocean|hcloud|linode|vultr|oci|ibm|alicloud|exoscale|scaleway|ovh|upcloud|cloudflare|heroku|fly|render|railway|runpod|vastai|lambdalabs|paperspace|coreweave|kubernetes|helm|vercel|netlify|github|null|random|local|tls|time|archive|external|http|template|supabase|neon|mongodbatlas|planetscale|confluent|snowflake|databricks|fastly|akamai|equinix|metal|openstack|vsphere|proxmox|ionoscloud|stackit|tencentcloud|huaweicloud|volcengine|ucloud|ksyun)_/

/** The billed resource a piece of infrastructure code declares (its type or class name), or null. */
export function billedResourceIn(text: string): string | null {
  const t = String(text ?? '').slice(0, 512 * 1024)
  // Terraform and OpenTofu: resource "aws_instance" "web" { ... } (and its JSON form: "aws_instance": { ... }).
  for (const m of t.matchAll(/\bresource\s+"([a-z0-9_]+)"|"([a-z][a-z0-9]*_[a-z0-9_]+)"\s*:\s*\{/g)) {
    const type = m[1] ?? m[2] ?? ''
    if (!PROVIDER_PREFIX.test(type)) continue
    if (billedType(type.replace(PROVIDER_PREFIX, ''))) return type
  }
  // A paid plan set in the files (a Cloudflare zone's plan, a hosting plan): plan = "pro".
  const plan = /\b(plan|tier|sku_name|sku)\s*=\s*"([^"]+)"/.exec(t)
  if (plan && !FREE_VALUE.test(plan[2])) return `${plan[1]} = "${plan[2]}"`
  // CloudFormation, SAM and serverless.yml: Type: AWS::EC2::Instance.
  for (const m of t.matchAll(/\bAWS::(\w+)::(\w+)/g)) if (billedType(`${m[1]}_${m[2]}`)) return `AWS::${m[1]}::${m[2]}`
  // ARM and Bicep: Microsoft.Compute/virtualMachines.
  const arm = /\bMicrosoft\.(Compute\/(virtualMachines|virtualMachineScaleSets)|DBfor\w+\/\w+|Sql\/servers|Cache\/\w+|ContainerService\/managedClusters|Network\/(natGateways|loadBalancers|applicationGateways|azureFirewalls|virtualNetworkGateways)|Web\/serverfarms|DocumentDB\/\w+|MachineLearningServices\/\w+|ContainerInstance\/\w+|Synapse\/\w+|HDInsight\/\w+)\b/.exec(t)
  if (arm) return `Microsoft.${arm[1]}`
  // Pulumi YAML and Deployment Manager: type: aws:ec2:Instance, type: compute.v1.instance.
  for (const m of t.matchAll(/\btype:\s*["']?([a-z0-9-]+:[A-Za-z0-9/.]+:[A-Za-z0-9]+|[a-z]+\.v\d\w*\.[A-Za-z]+)\b/g)) if (billedType(m[1].split(/[:.]/).slice(1).join('_'))) return m[1]
  // CDK, CDKTF, Pulumi and SST code: new ec2.Instance(, new rds.DatabaseCluster(, aws.ec2.Instance(, ec2.NewInstance(.
  for (const m of t.matchAll(/(?:\bnew\s+(?:[\w$]+\.)*|\b[\w$]+\.(?:New)?)([A-Z][A-Za-z0-9]*)\s*[(<]/g)) if (billedType(m[1])) return m[1]
  // SST's Service and CDK's default VPC (it makes NAT gateways unless told not to).
  if (/\bsst\.aws\.Service\s*\(/.test(t)) return 'sst.aws.Service'
  if (/['"]aws-cdk-lib(\/aws-ec2)?['"]|\bfrom\s+aws_cdk\b|\bimport\s+aws_cdk\b/.test(t) && /\b(ec2\.)?Vpc\s*\(/.test(t) && !/\bnat_?[Gg]ateways\s*[:=]\s*0\b/.test(t)) return 'ec2.Vpc (with NAT gateways)'
  return null
}

const IAC_EXT = /\.(tf|tf\.json|hcl|ya?ml|json|ts|mts|js|mjs|cjs|py|go|cs|java|bicep|jsonc)$/i
const SKIP_DIRS = /^(node_modules|\.git|\.terraform|\.pulumi|cdk\.out|\.sst|\.serverless|\.aws-sam|dist|build|out|coverage|venv|\.venv|__pycache__|target|bin\/Debug|obj)$/i

const joinPath = (base: string | undefined, to: string): string => {
  if (/^([A-Za-z]:[\\/]|[\\/])/.test(to) || !base) return to
  return `${base.replace(/[\\/]+$/, '')}/${to.replace(/^\.[\\/]/, '')}`
}

/** The files of a folder an IaC tool reads (bounded), with up to two levels of subfolders; undefined when it can't be listed. */
function folderTexts(dir: string, r: DirReader, ext: RegExp, depth = 0, out: { files: number; texts: [string, string][] } = { files: 0, texts: [] }): { files: number; texts: [string, string][] } | undefined {
  if (!r.listDir || !r.readFile) return undefined
  let names: string[] | undefined
  try {
    names = r.listDir(dir)
  } catch {
    names = undefined
  }
  if (!names) return depth === 0 ? undefined : out
  for (const n of names.slice(0, 400)) {
    if (out.files >= 60) break
    const p = joinPath(dir, n)
    if (ext.test(n)) {
      let t: string | undefined
      try {
        t = r.readFile(p)
      } catch {
        t = undefined
      }
      if (t !== undefined) {
        out.files++
        out.texts.push([n, t])
      }
    } else if (depth < 2 && !/\./.test(n) && !SKIP_DIRS.test(n)) folderTexts(p, r, ext, depth + 1, out)
  }
  return out
}

const valueAfter = (args: string[], re: RegExp): string | undefined => {
  for (let i = 0; i < args.length; i++) {
    const eq = /^(-{1,2}[\w-]+)[=:](.*)$/.exec(args[i])
    if (eq && re.test(eq[1])) return eq[2]
    if (re.test(args[i])) return args[i + 1]
  }
  return undefined
}

/** Which IaC tool a command runs and what it reads: its folder, or its template files. Null when it creates nothing. */
function iacOf(argv: string[]): { tool: string; dir?: string; templates?: string[]; remote?: boolean } | null {
  const name = programOf(argv[0] ?? '')
  const args = argv.slice(1)
  const pos = args.filter((w) => !w.startsWith('-')).map((w) => w.toLowerCase())
  const flags = args.map((w) => w.toLowerCase())
  if ((name === 'terraform' || name === 'tofu') && pos.includes('apply') && !flags.some((f) => /^-destroy$/.test(f))) return { tool: name, dir: valueAfter(args, /^-chdir$/) }
  if (name === 'terragrunt' && pos.includes('apply') && !flags.includes('-destroy')) return { tool: name, dir: valueAfter(args, /^--terragrunt-working-dir$|^--working-dir$/) }
  if (name === 'cdktf' && /^(deploy|apply)$/.test(pos[0] ?? '')) return { tool: name }
  if (name === 'pulumi' && /^(up|update)$/.test(pos[0] ?? '')) return { tool: name, dir: valueAfter(args, /^(-C|--cwd)$/) }
  if (name === 'cdk' && pos[0] === 'deploy') return { tool: name }
  if (name === 'sst' && pos[0] === 'deploy') return { tool: name }
  if ((name === 'serverless' || name === 'sls') && pos[0] === 'deploy' && pos[1] !== 'function') {
    const cfg = valueAfter(args, /^(-c|--config)$/)
    return cfg ? { tool: name, templates: [cfg] } : { tool: name }
  }
  if (name === 'sam' && /^(deploy|sync)$/.test(pos[0] ?? '')) {
    const t = valueAfter(args, /^(-t|--template-file|--template)$/)
    return { tool: name, templates: t ? [t] : ['template.yaml', 'template.yml', 'template.json', '.aws-sam/build/template.yaml'] }
  }
  if (name === 'aws' && pos[0] === 'cloudformation' && /^(deploy|create-stack|update-stack|create-change-set|execute-change-set)$/.test(pos[1] ?? '')) {
    if (pos[1] === 'execute-change-set') return { tool: 'aws cloudformation', remote: true }
    const file = valueAfter(args, /^--template-file$/)
    const body = valueAfter(args, /^--template-body$/)
    if (file) return { tool: 'aws cloudformation', templates: [file] }
    if (body && /^file:\/\//i.test(body)) return { tool: 'aws cloudformation', templates: [body.replace(/^file:\/\//i, '')] }
    return { tool: 'aws cloudformation', remote: true }
  }
  if (name === 'az' && ((pos[0] === 'deployment' && pos.includes('create')) || (pos[0] === 'stack' && pos.includes('create')))) {
    const file = valueAfter(args, /^(-f|--template-file)$/)
    return file ? { tool: 'az deployment', templates: [file] } : { tool: 'az deployment', remote: true }
  }
  if (name === 'gcloud' && pos[0] === 'deployment-manager' && /^(create|update)$/.test(pos[2] ?? '')) {
    const file = valueAfter(args, /^(--config|--template)$/)
    return file ? { tool: 'gcloud deployment-manager', templates: [file] } : { tool: 'gcloud deployment-manager', remote: true }
  }
  return null
}

/**
 * Why an infrastructure-as-code command would create billed resources, or null: its files are read for billed types
 * (machines, databases, NAT gateways, load balancers, clusters), and files it can't read, a remote module or a remote
 * template count as spending (fail closed).
 */
export function iacSpendWhy(argv: string[], r: DirReader): string | null {
  const iac = iacOf(argv)
  if (!iac) return null
  if (iac.remote) return `it creates cloud resources from a template CEO mode can’t read (${iac.tool}), which may be billed`
  const base = r.cwd || r.projectPath
  const read = (f: string): string | undefined => {
    try {
      return r.readFile?.(joinPath(base, f))
    } catch {
      return undefined
    }
  }
  if (iac.templates) {
    const texts = iac.templates.map(read).filter((t): t is string => t !== undefined)
    if (!texts.length) return `it creates cloud resources from files CEO mode can’t read (${iac.tool}), which may be billed`
    for (const t of texts) {
      const hit = billedResourceIn(t)
      if (hit) return `it creates billed cloud resources (${hit}) through ${iac.tool}`
    }
    return null
  }
  const dir = iac.dir ? joinPath(base, iac.dir) : base
  if (!dir) return `it creates cloud resources from files CEO mode can’t read (${iac.tool}), which may be billed`
  const tf = iac.tool === 'terraform' || iac.tool === 'tofu' || iac.tool === 'terragrunt'
  const got = folderTexts(dir, r, tf ? /\.(tf|tf\.json|hcl)$/i : IAC_EXT)
  if (!got || !got.files) return `it creates cloud resources from files CEO mode can’t read (${iac.tool}), which may be billed`
  // The tool's own project file must be among them (Pulumi.yaml, cdk.json, sst.config.ts, cdktf.json, serverless.yml):
  // without it CEO mode can't tell what the program creates.
  const marker = { pulumi: /^Pulumi\.ya?ml$/i, cdk: /^cdk\.json$/i, sst: /^sst\.config\.[mc]?[jt]s$/i, cdktf: /^cdktf\.json$/i, serverless: /^serverless\.(ya?ml|json|[mc]?[jt]s)$/i, sls: /^serverless\.(ya?ml|json|[mc]?[jt]s)$/i }[iac.tool as 'pulumi']
  if (marker && !got.texts.some(([n]) => marker.test(n))) return `it creates cloud resources from files CEO mode can’t read (${iac.tool}), which may be billed`
  for (const [file, t] of got.texts) {
    // A module (or terragrunt's terraform source) fetched from elsewhere can't be read here. A provider's source
    // (required_providers { aws = { source = "hashicorp/aws" } }) is not a module.
    const remoteModule = /\bmodule\s+"[^"]*"\s*\{[^}]*?\bsource\s*=\s*"(?!\.{1,2}[\\/])[^"]+"/.test(t) || (/\.hcl$/i.test(file) && /\bterraform\s*\{[^}]*?\bsource\s*=\s*"(?!\.{1,2}[\\/])[^"]+"/.test(t))
    if (tf && remoteModule) return `it creates cloud resources from a module CEO mode can’t read (${iac.tool}), which may be billed`
    const hit = billedResourceIn(t)
    if (hit) return `it creates billed cloud resources (${hit}) through ${iac.tool}`
  }
  return null
}

// Cloud client libraries that start billed machines (Google's InstancesClient().insert, Azure's begin_create_or_update).
export const BILLED_CLIENT_CALL =
  /\b(InstancesClient|InstanceGroupManagersClient|RegionInstanceGroupManagersClient|ReservationsClient|TpuClient|ClusterManagerClient|CloudSqlInstancesServiceClient|SqlInstancesServiceClient|CloudRedisClient|NotebookServiceClient|JobServiceClient|EndpointServiceClient|ComputeManagementClient|ContainerServiceClient|RedisManagementClient|PostgreSQLManagementClient)\b[\s\S]{0,2000}?\.\s*(insert|create\w*|begin_create\w*|beginCreate\w*|deploy_model|deployModel|resize|set_machine_type)\s*\(/

// ---- The CEO log's flag: an outward write to a host CEO mode doesn't know ----

// Hosts whose writes are everyday work (code hosting, chat, mail, the owner's own sites, hosting and package
// registries): a write to any other host is let through and flagged in the CEO log for the owner to read.
const KNOWN_WRITE_HOST = host(
  [
    'github\\.com', 'githubusercontent\\.com', 'gitlab\\.com', 'bitbucket\\.org', 'slack\\.com', 'discord\\.com', 'discordapp\\.com', 'mailgun\\.net',
    'sendgrid\\.com', 'resend\\.com', 'postmarkapp\\.com', 'cloudflare\\.com', 'r2\\.cloudflarestorage\\.com',
    'vercel\\.com', 'netlify\\.com', 'npmjs\\.org', 'npmjs\\.com', 'pypi\\.org', 'x\\.com', 'twitter\\.com', 'evani\\.app', 'evani\\.dev', 'snoaper\\.uk',
    'notion\\.com', 'linear\\.app', 'supabase\\.co', 'codemagic\\.io', 'expo\\.dev', 'googleapis\\.com', 'google\\.com', 'microsoft\\.com',
    'office\\.com', 'live\\.com', 'apple\\.com', 'chimpvibe\\.com', 'sentry\\.io'
  ].join('|')
)

// Google's cloud APIs that start billed machines, databases and jobs are not "known" (the third review's S2): a write
// there gets the purchase-shape check (a machine size, a tier) like any host's. The rest of googleapis.com (Drive,
// Gmail, Calendar, Sheets, YouTube's uploads) stays known.
const BILLED_CLOUD_HOST = /^https?:\/\/([a-z0-9-]+-)?(compute|container|sqladmin|redis|memcache|file|tpu|alloydb|spanner|bigtableadmin|dataproc|dataflow|composer|notebooks|workstations|run|cloudfunctions|appengine|aiplatform|ml|batch|lifesciences|netapp|vmwareengine|baremetalsolution|looker|datafusion|datastream|metastore|gkehub|gkemulticloud|edgecontainer|networkconnectivity|cloudbuild|artifactregistry)\.googleapis\.com([:/?#]|$)/i

/** Whether a write to this address is everyday work CEO mode knows (it never decides anything; only the log reads it). */
export const knownWriteHost = (url: string): boolean => localAddress(url) || (KNOWN_WRITE_HOST.test(url) && !BILLED_CLOUD_HOST.test(url))

// Hosts whose paths carry names people chose (a repository, a package, a page, a channel): a word such as "buy" there
// is a name, not a purchase step, so their paths aren't read for one (their billing addresses are listed in
// billedAddress). The owner's own sites, Cloudflare's, Vercel's, Netlify's and Supabase's are read like any host's (the
// third review's S2: evani.app/api/billing/checkout, a worker's /charge).
const NAMED_PATH_HOST = /^https?:\/\/([^/?#\s]*\.)?(github\.com|githubusercontent\.com|gitlab\.com|bitbucket\.org|slack\.com|discord\.com|discordapp\.com|npmjs\.org|npmjs\.com|pypi\.org|x\.com|twitter\.com|notion\.com|linear\.app|sentry\.io|chimpvibe\.com|google\.com|microsoft\.com|office\.com|live\.com|apple\.com)([:/?#]|$)/i
