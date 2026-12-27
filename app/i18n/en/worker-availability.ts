// English dictionary, keys for the Worker availability page
// (worker.availability.*) plus the "My" page entry link
// (worker.me.availabilityLink), and the open-jobs availability filter keys
// #3116 will use (worker.jobs.onlyAvailable*). Key sets across languages are
// kept identical via Record<MessageKey, string>.
export default {
  "worker.me.availabilityLink": "My availability",
  "worker.availability.metaTitle": "My availability · Worko",
  "worker.availability.title": "My availability",
  "worker.availability.description":
    "Set the weekly time ranges you are available to work, in New Zealand local time. If nothing is set, there is no limit.",
  "worker.availability.field.start": "Start",
  "worker.availability.field.end": "End",
  "worker.availability.addSlot": "Add a time range",
  "worker.availability.remove": "Remove",
  "worker.availability.save": "Save",
  "worker.availability.saving": "Saving…",
  "worker.availability.saved": "Availability saved.",
  // Error copy — values must stay identical to AVAILABILITY_ERROR
  // (app/worker/availability-form.ts).
  "worker.availability.error.order":
    "The start time must be earlier than the end time.",
  "worker.availability.error.overlap":
    "Time ranges on the same day cannot overlap.",
  "worker.availability.error.tooMany":
    "A day can have at most 6 time ranges.",
  "worker.availability.error.format":
    "Enter times as 24-hour HH:MM, and fill both start and end.",
  // Temporary unavailable dates (#3112): one Pacific/Auckland local day per
  // entry; error key values must stay identical to UNAVAILABLE_DATE_ERROR
  // (app/worker/unavailable-dates.ts).
  "worker.availability.unavailable.title": "Days I'm unavailable",
  "worker.availability.unavailable.description":
    "Add a single day you are not available at all, for example this Saturday. Dates in the past are dropped the next time you save.",
  "worker.availability.unavailable.date": "Date",
  "worker.availability.unavailable.add": "Add",
  "worker.availability.unavailable.empty":
    "No unavailable days yet — your usual weekly hours apply to every date.",
  "worker.availability.unavailable.error.format":
    "Enter a real date (YYYY-MM-DD).",
  "worker.availability.unavailable.error.past":
    "That date has already passed — pick today or later.",
  "worker.availability.unavailable.error.tooFar":
    "Pick a date within 365 days from today.",
  "worker.availability.unavailable.error.tooMany":
    "You can list at most 60 unavailable days.",
  // Open-jobs availability filter (#3116): kept here so #3116 does not have
  // to touch the dictionaries.
  "worker.jobs.onlyAvailable": "Only jobs I'm free for",
  // Visible short label of the toolbar chip; the full text above is its
  // aria-label and title.
  "worker.jobs.onlyAvailableShort": "I'm free",
  "worker.jobs.onlyAvailableNoSchedule":
    "You haven't set your availability, so only clashes with your current jobs are hidden.",
  "worker.jobs.onlyAvailableEmpty":
    "No open jobs fit your availability right now.",
};
