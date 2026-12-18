# The user layer's packages, each under a name, so that a project can
# leave one out. A list of packages cannot have an element removed by a
# later definition, only replaced whole, and replacing
# `environment.systemPackages` throws away every other module's packages
# with it.
#
# `mkRunner` imports this beside the core rather than the core importing
# it: content may disable the core, which disables what the core imports,
# and the user layer's definitions would then name an option that does
# not exist.
{ config, lib, ... }:
let
  entries = config.igloo.userPackages;
in
{
  options.igloo.userPackages = lib.mkOption {
    type = lib.types.attrsOf (
      lib.types.submodule {
        options = {
          package = lib.mkOption {
            type = lib.types.nullOr lib.types.package;
            default = null;
            description = ''
              The package, which the user layer gives as a store path.
            '';
          };
          enable = lib.mkOption {
            type = lib.types.bool;
            default = true;
            description = ''
              Whether the guest gets the package. A project sets this to
              `false` to leave out one the user layer gives every guest.
            '';
          };
        };
      }
    );
    default = { };
    example = lib.literalExpression "{ claude-code.enable = false; }";
    description = ''
      The packages `programs.igloo.guest.packages` gives every guest,
      each by its package name, as `lib.getName` gives it.
    '';
  };

  config = {
    environment.systemPackages = lib.mapAttrsToList (_: entry: entry.package) (
      lib.filterAttrs (_: entry: entry.enable && entry.package != null) entries
    );

    # A warning rather than an error, since a project's `igloo.nix` may
    # have been written beside some other user layer, listing other
    # packages.
    warnings = lib.mapAttrsToList (
      name: _:
      "${
        lib.showOption [
          "igloo"
          "userPackages"
          name
        ]
      }: no layer gives a package of this name, so this setting does nothing."
    ) (lib.filterAttrs (_: entry: entry.package == null) entries);
  };
}
