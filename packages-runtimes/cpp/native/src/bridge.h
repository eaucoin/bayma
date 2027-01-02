// Written by bun run generate, from what bayma's server is made with.

#pragma once

#include "llvm/ADT/StringRef.h"

#include <cstddef>
#include <cstdint>

namespace bayma {

/// Tells bayma the host is ready for its next command.
inline constexpr llvm::StringLiteral Prompt = "BAYMA> ";

/// The version of exec spec the host reads.
inline constexpr std::int64_t SpecVersion = 1;

/// The longest message the host says.
inline constexpr std::size_t MaxMessageBytes = 61440;

/// What the host says for what it leaves out of a message.
inline constexpr llvm::StringLiteral TruncationMarker =
    "…Bayma truncated runtime message…";

} // namespace bayma
