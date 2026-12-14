// Evani.commons: the records of the clean rebuild and their strict readers. The file itself is
// platform/protocol/commonsRecords.ts, beside the one quality bar (commonsQuality.ts): the website's server reads round
// receipts with the very same reader (step W-2), and its plain TypeScript reading takes a shared file only from its own
// package. Everything in Evani.App keeps importing it from here.
export * from '../../platform/protocol/commonsRecords.ts'
