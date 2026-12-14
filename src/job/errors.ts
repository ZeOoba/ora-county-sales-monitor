/** An error whose message this job wrote itself. Only these (and NotionError) may be printed: the log is public. */
export class JobError extends Error {}
