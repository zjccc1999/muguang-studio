package backend

import "sync"

// userMutationMu serializes user administration so the last-active-admin
// invariant cannot be raced by concurrent demote/disable/delete requests.
var userMutationMu sync.Mutex
