// English dictionary, keys for the Requester's Favorite / Block list page
// (requester.workers.*, #2260, split from #1479). Each row shows the mark
// kind, when it was set and the latest Job that worker did for this
// requester — never the worker's name or phone (ADR 0013). Key sets across
// languages are kept identical via Record<keyof typeof en, string>.
export default {
  "requester.workers.metaTitle": "Favorites & blocks · Worko",
  "requester.workers.title": "Favorites & blocks",
  "requester.workers.description":
    "Workers you have marked, shown by the latest job they did for you.",
  "requester.workers.column.kind": "Mark",
  "requester.workers.column.markedAt": "Marked on",
  "requester.workers.column.job": "Latest job",
  "requester.workers.kind.favorite": "Favorite",
  "requester.workers.kind.block": "Block",
  "requester.workers.noJob": "No job to show",
  "requester.workers.empty": "You have not marked any workers yet.",
  "requester.workers.column.actions": "Actions",
  "requester.workers.unmark": "Remove",
  // #3311: block action on favorite rows, same wording as the mark button
  // on the job detail page.
  "requester.workers.block": "Block",
  "requester.workers.unmarkConflict":
    "This list has changed since you opened it. Check the refreshed list and try again.",
};
