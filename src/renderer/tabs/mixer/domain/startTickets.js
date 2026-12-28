// Which start of a sound still counts. Starting a sound takes time (it loads
// first), and meanwhile it can be taken out of the mix, deleted, or started
// again. Each start takes a ticket; after every wait it asks whether its
// ticket is still the one, and does nothing when it is not.
export function createStartTickets() {
  const current = new Map()
  let last = 0
  return {
    /** A new start of this sound; it replaces any earlier one still running. */
    take(id) {
      current.set(id, ++last)
      return last
    },
    holds: (id, ticket) => current.get(id) === ticket,
    /** Is any start of this sound running? */
    running: (id) => current.has(id),
    /** The start finished, or must not finish any more. */
    drop: (id) => current.delete(id)
  }
}
