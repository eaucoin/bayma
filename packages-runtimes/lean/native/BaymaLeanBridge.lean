/-! Written by bun run generate, from what bayma's server is made with. -/

namespace BaymaLeanHost

/-- Written whenever the host is ready for a command. -/
def prompt : String := "BAYMA> "

/-- The version of execution spec the host reads. -/
def specVersion : Nat := 1

/-- The longest message the host says. -/
def maxMessageBytes : Nat := 61440

/-- What the host says for what it leaves out of a message. -/
def truncationMarker : String := "…Bayma truncated runtime message…"

/-- What the host writes checkpoints as. -/
def codecId : String := "lean-environment-v1"
def codecVersion : Nat := 1
def payloadKind : String := "binary-sidecar"

end BaymaLeanHost
