# Go: modules through the Go module proxy, and the checksum database that
# vouches for them.
#
# The proxy sends a large module, and a toolchain that `GOTOOLCHAIN` asks
# for, to storage.googleapis.com instead, which this list leaves out: anyone
# can put a file there, so a project that needs one lists it itself.
[
  "proxy.golang.org"
  "sum.golang.org"
]
