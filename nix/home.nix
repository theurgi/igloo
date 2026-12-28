# The user layer, declared rather than hand-written, and the `igloo` that
# carries it. The layer is a store directory holding the two files a
# project's layer holds, and with them the templates a new project's
# files are written from. The installed `igloo` is wrapped with
# `IGLOO_USER_LAYER` naming it — so nothing is written under `~/.config`
# for anyone to mistake for a file to edit, and a generation's `igloo` and
# its configuration roll back together.
#
# **Nothing here re-validates policy.** `Config.ts` already checks keys
# against the layer they are allowed in and says where a misplaced one
# belongs; a typed option per setting would be a second schema to keep in
# step with it, and the failure mode of drifting is worse than the typo it
# would catch. So `policy` is freeform, which also means it merges across
# modules the way any other attribute set does.
{ cli }:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.programs.igloo;

  policyJson = pkgs.writeText "igloo-policy.json" (builtins.toJSON cfg.policy);

  # Read back through `builtins.fromJSON` rather than rendered as Nix:
  # the policy plane is data, `import`ed with no arguments and read key
  # by key, and generating Nix syntax for it would invite the belief
  # that `lib.mkIf` works in the result. It does not, by design.
  #
  # The store path is absolute because this file is reached through a
  # symlink, and a relative path beside it would resolve next to the
  # link's target instead.
  policyFile = pkgs.writeText "igloo-policy.nix" ''
    builtins.fromJSON (builtins.readFile ${policyJson})
  '';

  # A module path usually names a file inside some store path — in a
  # flake-based configuration, that configuration's own source.
  # `toString` keeps the path but drops the dependency, so nothing would
  # hold that source and the next garbage collection would delete what
  # the layer imports. Interpolating the path instead is shorter and
  # wrong: it copies the one file out on its own, and the module's
  # relative imports stop resolving.
  #
  # So the whole store path holding the module is copied, under the name
  # it already has, and the module is named inside the copy. For a
  # source, such as a flake's, the copy has the same contents and name,
  # so it is the same store path, now a dependency of the layer.
  # `builtins.appendContext` would attach the dependency without the
  # copy, but it requires the store path to exist already, and a Nix that
  # serves a flake's source before copying it into the store fails there.
  # A string that carries its context already, such as
  # `"${self}/igloo/vm.nix"`, has its dependency and is used as it is. A
  # path outside the store is refused by an assertion below, since igloo
  # could not read it.
  modulePath =
    module:
    let
      path = toString module;
      parts = builtins.match "(${lib.escapeRegex builtins.storeDir}/[^-/]+-([^/]+))(/.*)?" path;
      holder = builtins.elemAt parts 0;
      name = builtins.elemAt parts 1;
      rest = lib.defaultTo "" (builtins.elemAt parts 2);
    in
    if parts == null || builtins.hasContext path then
      path
    else
      "${
        builtins.path {
          path = /. + holder;
          inherit name;
        }
      }${rest}";

  # Each package's store paths, under the name a project turns it off by.
  # The same path listed twice, as two modules that each add one package
  # would list it, is one package; two paths of one name are refused below.
  packagesByName = lib.mapAttrs (_: group: lib.unique (map toString group)) (
    lib.groupBy lib.getName cfg.guest.packages
  );

  # Packages are passed as store paths, not as names for the guest's
  # nixpkgs to resolve. That is what lets a layer use anything the
  # configuration declaring it can reach — another flake's packages, a
  # different pin, an overlay — without the layer itself having to fetch
  # anything. They are built by *this* `pkgs`, so a divergent pin can put
  # two of something in the guest's closure. Each goes under its name in
  # `igloo.userPackages` (`nix/user-packages.nix`), where a project's
  # module can leave it out.
  guestFile = pkgs.writeText "igloo.nix" ''
    { ... }:
    {
      imports = [
        ${lib.concatMapStringsSep "\n    " modulePath cfg.guest.modules}
      ];
      ${lib.concatStringsSep "\n  " (
        lib.mapAttrsToList (
          name: paths:
          "igloo.userPackages.${lib.strings.escapeNixString name}.package = builtins.storePath \"${lib.head paths}\";"
        ) packagesByName
      )}
    }
  '';

  # Each set of templates, by the name `igloo init --template` chooses it
  # by, its layers made one directory.
  templateSets = lib.mapAttrs (import ./template-set.nix { inherit lib pkgs; }) cfg.templates;

  # Absolute, since a layer is read by an `igloo` run from anywhere.
  projectRoots = map (
    root:
    if root == "~" || lib.hasPrefix "~/" root then
      config.home.homeDirectory + lib.removePrefix "~" root
    else
      root
  ) cfg.projectRoots;

  # The same two names a project's layer uses, in one directory, so a
  # layer reads the same whichever of the two it is. The templates are
  # the user layer's alone, a directory per set under `templates/`: a
  # project is not there yet when they are written.
  layer = pkgs.linkFarm "igloo-user-layer" (
    [
      {
        name = "igloo.nix";
        path = guestFile;
      }
      {
        name = "igloo-policy.nix";
        path = policyFile;
      }
    ]
    ++ lib.optional (projectRoots != [ ]) {
      name = "project-roots.json";
      path = pkgs.writeText "igloo-project-roots.json" (builtins.toJSON projectRoots);
    }
    ++ lib.mapAttrsToList (name: dir: {
      name = "templates/${name}";
      path = dir;
    }) templateSets
  );

  # A wrapper around the package's own wrapper, which already sets
  # everything else igloo needs, so a new layer is a new shell script
  # rather than a new build of the CLI.
  wrapped = pkgs.symlinkJoin {
    name = "igloo";
    paths = [ cfg.package ];
    nativeBuildInputs = [ pkgs.makeWrapper ];
    postBuild = ''
      wrapProgram $out/bin/igloo --set IGLOO_USER_LAYER ${layer}
    '';
    meta.mainProgram = "igloo";
  };
in
{
  options.programs.igloo = {
    enable = lib.mkEnableOption "igloo, with this user's layer";

    package = lib.mkOption {
      type = lib.types.package;
      default = cli;
      defaultText = lib.literalExpression "igloo.packages.\${system}.default";
      description = ''
        The igloo package to install. It is wrapped with this user
        layer, so changing a setting rebuilds the wrapper and not the
        package.
      '';
    };

    policy = lib.mkOption {
      # Freeform but for `profiles`, whose entries are each one definition:
      # merged as any other attribute set, two modules defining a profile
      # of the same name would join their sets into one neither wrote. And
      # `sites`, whose lists two modules join, as any list option's.
      type = lib.types.submodule {
        freeformType = lib.types.attrsOf lib.types.anything;
        options.profiles = lib.mkOption {
          type = lib.types.attrsOf (lib.types.uniq lib.types.anything);
          default = { };
          description = ''
            Broker profiles this user defines, each by name, for any
            project's brokered credential to grant: one imported from a
            flake, or one of igloo's replaced. One definition per name.
          '';
        };
        options.sites = lib.mkOption {
          type = lib.types.attrsOf (lib.types.listOf lib.types.anything);
          default = { };
          example = lib.literalExpression ''
            {
              base = [ "@github" "@nix" ];
              pypi = [ "pypi.example.com" ];
            }
          '';
          description = ''
            Lists of sites this user defines, each by name, for any
            layer's `network` to name as `"@name"`: each entry a
            hostname, or another list's `"@name"`. One of igloo's is
            replaced by defining a list of its name. Defining a list lets
            nothing through until a `network` names it. Modules that
            define the same list join their entries.
          '';
        };
      };
      default = { };
      example = lib.literalExpression ''
        {
          network = [ "@github" "@pypi" ];
          mem = 8 * 1024;
          vcpu = 4;
        }
      '';
      description = ''
        The user layer's policy, written to `igloo-policy.nix`. Freeform
        on purpose: igloo validates these keys itself, naming the file
        and the layer a misplaced setting belongs in.
      '';
    };

    templates = lib.mkOption {
      # Coerced rather than either of two types, so that a lone directory
      # in one module and sets by name in another merge into one set of
      # sets, the directory among them as `default`. A set's directory is
      # coerced to a list for the same reason: one module's layers join
      # another's.
      type = lib.types.coercedTo lib.types.path (dir: { default = dir; }) (
        lib.types.attrsOf (
          lib.types.coercedTo lib.types.path lib.singleton (lib.types.listOf lib.types.path)
        )
      );
      default = { };
      example = lib.literalExpression ''
        {
          default = ./igloo/templates/base;
          rust = [ ./igloo/templates/base ./igloo/templates/rust ];
        }
      '';
      description = ''
        Sets of files a new project starts with, each by name and each a
        directory, or a list of directories. A directory is laid out like
        a project's root: `.vscode/settings.json` in it becomes `.vscode/settings.json` in the project, and
        `workspace/CLAUDE.md` becomes `workspace/CLAUDE.md`. A link in
        it is made as a link. `igloo init --template <name>` writes the
        set of that name when it creates a project, and `igloo init`
        alone the set named `default`, if there is one. It fills in
        `@project_root@`, `@project_name@` and each `@name@` given as
        `--set name=value`, and never writes them again: from then on a
        file is the project's.

        A list is a set's layers. The set holds the files of all of them,
        and a later layer's file replaces an earlier one's at the same
        path, whole. A path that is a directory in one layer and a file
        or a link in another is refused. Modules that define the same
        set join their layers, in an order that follows their imports: a
        module whose layer is to come last gives it as
        `lib.mkAfter [ ./laptop ]`.

        A lone directory is the set named `default`. Each directory is a
        path, or a derivation that builds it, for a value this
        configuration knows, such as a package's path. A name is made of
        letters, digits, `_`, `.` and `-`, and starts with a letter, a
        digit or `_`.
      '';
    };

    projectRoots = lib.mkOption {
      # A string and not a path: a path written to the layer would be
      # copied into the store, projects and all.
      type = lib.types.listOf (lib.types.strMatching "/.*|~(/.*)?");
      default = [ ];
      example = [ "~/projects" ];
      description = ''
        The directories your projects are in, for `igloo ls --all` to
        list the projects directly under each, stopped ones included.
        Strings, each an absolute path or one starting with `~/`. A
        project anywhere else works as it does here, and is listed while
        its VM is running.
      '';
    };

    guest = {
      modules = lib.mkOption {
        type = lib.types.listOf lib.types.path;
        default = [ ];
        example = lib.literalExpression "[ ./igloo/vm.nix ]";
        description = ''
          NixOS modules for every VM this user runs, as paths. Paths and
          not inline values: these are evaluated later, on the host,
          against the runner's own `pkgs` rather than this one. Each
          must be inside the store — any path is, in a flake-based
          configuration — because that evaluation reads nothing on the
          host outside the store, the layer files and the project's
          workspace. It is kept alive by this configuration, along with
          the rest of the source it sits in, so its relative imports
          keep resolving.
        '';
      };

      packages = lib.mkOption {
        type = lib.types.listOf lib.types.package;
        default = [ ];
        example = lib.literalExpression ''
          (with pkgs; [ bun git ripgrep ])
          ++ [ inputs.some-flake.packages.''${system}.default ]
        '';
        description = ''
          Packages every VM this user runs gets. Evaluated here and
          passed to the guest as store paths, so anything this
          configuration can reach works — including another flake's
          packages, without the layer having to fetch them itself.

          Each is named by its package name, as `lib.getName` gives it:
          `claude-code` for `pkgs.claude-code`. A project leaves one out
          by that name in its `igloo.nix`, with
          `igloo.userPackages.claude-code.enable = false;`. Two packages
          of one name are refused, since a project could not tell them
          apart; one package listed twice is one.
        '';
      };
    };
  };

  config = lib.mkIf cfg.enable {
    assertions =
      # Here rather than at launch, where the same path would fail as
      # nix refusing to read a file, with nothing to say which setting
      # named it.
      map (module: {
        assertion = lib.hasPrefix "${builtins.storeDir}/" (toString module);
        message = ''
          programs.igloo.guest.modules: ${toString module} is outside the
          Nix store. igloo builds a VM without reading anything on the
          host but the store, the layer files and the project's
          workspace, so it could not import this. In a flake-based
          configuration every path is in the store.
        '';
      }) cfg.guest.modules
      # The layer holds one package per name, so without this the others
      # would be left out without a word.
      ++ lib.mapAttrsToList (name: paths: {
        assertion = lib.length paths == 1;
        message = ''
          programs.igloo.guest.packages: ${lib.concatStringsSep " and " paths}
          share the name ${name}. A project leaves out a package of the user
          layer by its name, as ${
            lib.showOption [
              "igloo"
              "userPackages"
              name
              "enable"
            ]
          } = false, so a name has to be one package's. Keep one of them.
        '';
      }) packagesByName
      # A set's name is a directory in the layer and the argument to
      # `--template`, so one holding a `/` would be somewhere else in the
      # layer, and one starting with `-` would read as a flag.
      ++ map (name: {
        assertion = builtins.match "[A-Za-z0-9_][A-Za-z0-9_.-]*" name != null;
        message = ''
          programs.igloo.templates: ${builtins.toJSON name} is not a set's
          name. A name is made of letters, digits, _, . and -, and starts
          with a letter, a digit or _, so that `igloo init --template`
          can take it and the layer can hold it as a directory.
        '';
      }) (lib.attrNames cfg.templates);
    home.packages = [ wrapped ];
  };
}
