# One set of templates from its layers, directories laid out like a
# project's root, first to last. A later layer's file or link replaces an
# earlier one's at the same path, and a directory holds what every layer
# has in it. A set of one layer is that directory itself.
{ lib, pkgs }:
name: layers:
let
  # A path is copied into the store under a name of its own: under its
  # basename, a directory such as `.templates` would be refused, since no
  # store path begins with a dot. Anything else is a derivation or a store
  # path already.
  inStore =
    dir:
    if builtins.isPath dir then
      builtins.path {
        path = dir;
        name = "igloo-templates";
      }
    else
      dir;
  dirs = map inStore layers;
in
if lib.length dirs == 1 then
  lib.head dirs
else
  pkgs.runCommandLocal "igloo-templates" { set = name; } ''
    refuse() {
      echo "programs.igloo.templates.$set: $1" >&2
      exit 1
    }

    mkdir "$out"
    for layer in ${lib.escapeShellArgs dirs}; do
      if [ ! -d "$layer" ]; then
        refuse "$layer is not a directory in the Nix store"
      fi
      # A letter for its type, then its path in the layer. A directory
      # comes before what is in it.
      find "$layer/" -mindepth 1 -printf '%y%P\0' | while IFS= read -r -d "" entry; do
        path=''${entry:1}
        target=$out/$path
        there=nothing
        if [ -d "$target" ] && [ ! -L "$target" ]; then
          there=directory
        elif [ -e "$target" ] || [ -L "$target" ]; then
          there=file
        fi
        if [ "''${entry:0:1}" = d ]; then
          if [ "$there" = file ]; then
            refuse "$path is a directory in one layer and a file or a link in an earlier one"
          fi
          mkdir -p "$target"
        else
          if [ "$there" = directory ]; then
            refuse "$path is a file or a link in one layer and a directory in an earlier one"
          fi
          # Removed first, since a copy onto a link is written to the file
          # it leads to, or into the directory.
          rm -f "$target"
          cp --no-dereference --no-target-directory "$layer/$path" "$target"
        fi
      done
    done
  ''
