/**
 * Pure helpers for the optional anonymous-speaker sidecar.  Names are edited
 * manually by the user; nothing here infers identities from audio.
 */

function cleanName(value) {
  return String(value == null ? '' : value).trim().slice(0, 40)
}

/**
 * Apply a cluster-id -> display-name map without mutating the sidecar.
 * Empty names are removed so the quality report falls back to S0/S1 labels.
 */
export function applySpeakerNames(sidecar, names) {
  if (!sidecar || typeof sidecar !== 'object') return sidecar
  const clean = {}
  for (const [key, value] of Object.entries(names || {})) {
    const name = cleanName(value)
    if (name) clean[String(key)] = name
  }
  const clusters = (Array.isArray(sidecar.clusters) ? sidecar.clusters : []).map((cluster) => {
    const next = { ...cluster }
    const name = clean[String(cluster.id)]
    if (name) next.name = name
    else delete next.name
    return next
  })
  const byId = new Map(clusters.map((cluster) => [String(cluster.id), cluster.name]))
  const decorate = (item) => {
    const next = { ...item }
    const name = byId.get(String(item.cluster))
    if (name) next.displayName = name
    else delete next.displayName
    return next
  }
  return {
    ...sidecar,
    names: clean,
    clusters,
    turns: (Array.isArray(sidecar.turns) ? sidecar.turns : []).map(decorate),
    fragments: (Array.isArray(sidecar.fragments) ? sidecar.fragments : []).map(decorate),
  }
}

/** Names safe to show in the quality report and the speaker modal. */
export function speakerDisplayName(item) {
  return String((item && (item.displayName || item.name || item.speaker)) || '')
}
