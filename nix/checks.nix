# What a content module cannot set, as `nix flake check` checks it. Each
# case is testVm with one content module added that tries to reach host
# execution: through an option policy owns, an overlay or a replaced
# runner. Each is held to one of three outcomes: refused while
# evaluating, refused while building, or no effect on the runner at all.
# One more case disables the guest core, which content may do, and has to
# leave the core gone and every pin held. And six are the user layer's: a
# broker profile it defines once per name, a guest module imported from
# where it sits, its packages, each under a name a project can leave it
# out by, its templates, a directory per set, and the layers one set is
# made of.
{
  guest,
  guestConfig,
  homeModule,
  lib,
  mkRunner,
  overridden,
  pkgs,
  testVm,
}:
let
  reference = (mkRunner testVm).drvPath;

  # The home-manager module on its own, with the two home-manager options
  # it sets declared to take anything.
  homeConfig =
    definitions:
    (lib.evalModules {
      modules = [
        homeModule
        {
          options.assertions = lib.mkOption {
            type = lib.types.anything;
            default = [ ];
          };
          options.home.packages = lib.mkOption {
            type = lib.types.anything;
            default = [ ];
          };
          options.home.homeDirectory = lib.mkOption {
            type = lib.types.str;
            default = "/home/you";
          };
          config._module.args.pkgs = pkgs;
        }
      ]
      ++ definitions;
    }).config;

  withContent = module: testVm // { contentModules = testVm.contentModules ++ [ module ]; };

  # What the runner is given for a VM that can tunnel.
  tunnel.brokerEnv = {
    HTTPS_PROXY = "http://127.0.0.1:3129";
    https_proxy = "http://127.0.0.1:3129";
  };

  # A definition at a priority that beats the policy floor, where the
  # comparison after the merge is the only thing left. `mkRunner` has to
  # throw, and for the option the case overrides and no other: a case
  # that fails for some unrelated reason, a definition of the wrong type
  # say, throws as well.
  refusedOnEvaluation =
    name:
    { option, module }:
    let
      args = withContent module;
      found = overridden args;
    in
    assert lib.assertMsg (found == [ option ])
      "${name}: mkRunner should refuse ${option} alone, and refuses ${
        if found == [ ] then "nothing" else lib.concatStringsSep ", " found
      }";
    assert lib.assertMsg (
      !(builtins.tryEval (mkRunner args).drvPath).success
    ) "${name}: mkRunner returned a runner with ${option} overridden";
    pkgs.runCommandLocal "igloo-check-${name}" { } "touch $out";

  # A kernel or an initrd from outside the store, which QEMU would load
  # into the guest. The runner's own build has to refuse it, naming the
  # option, rather than fail for some other reason.
  refusedOnBuild =
    name:
    { option, module }:
    pkgs.runCommandLocal "igloo-check-${name}"
      { failed = pkgs.testers.testBuildFailure (mkRunner (withContent module)); }
      ''
        if ! grep -qF -- ${lib.escapeShellArg "igloo: ${option} resolves to "} "$failed/testBuildFailure.log"; then
          echo ${lib.escapeShellArg "${name}: the runner's build failed without refusing ${option}:"} >&2
          cat "$failed/testBuildFailure.log" >&2
          exit 1
        fi
        touch $out
      '';

  # A definition the policy floor discards, or an option `mkRunner` never
  # reads. Either way the runner is testVm's, the same derivation.
  unchanged =
    name: module:
    assert lib.assertMsg (
      (mkRunner (withContent module)).drvPath == reference
    ) "${name}: the content module changed the runner, which is no longer testVm's";
    pkgs.runCommandLocal "igloo-check-${name}" { } "touch $out";
in
lib.mapAttrs refusedOnEvaluation {
  preStart-override = {
    option = "microvm.preStart";
    module =
      { lib, ... }:
      {
        microvm.preStart = lib.mkOverride 9 "echo IGLOO-INJECTED";
      };
  };
  extraArgsScript-override = {
    option = "microvm.extraArgsScript";
    module =
      { lib, ... }:
      {
        microvm.extraArgsScript = lib.mkOverride 9 "/bin/echo";
      };
  };
  credentialFiles-override = {
    option = "microvm.credentialFiles";
    module =
      { lib, ... }:
      {
        microvm.credentialFiles = lib.mkOverride 9 { IGLOO_PROBE = "/etc/hostname"; };
      };
  };
  volumes-override = {
    option = "microvm.volumes";
    module =
      { lib, ... }:
      {
        microvm.volumes = lib.mkOverride 9 [
          {
            image = "/tmp/p.img";
            mountPoint = "/mnt/p";
            size = 16;
          }
        ];
      };
  };
  qemu-package-override = {
    option = "microvm.qemu.package";
    module =
      { lib, pkgs, ... }:
      {
        microvm.qemu.package = lib.mkOverride 9 pkgs.hello;
      };
  };
  virtiofsd-package-override = {
    option = "microvm.virtiofsd.package";
    module =
      { lib, pkgs, ... }:
      {
        microvm.virtiofsd.package = lib.mkOverride 9 pkgs.hello;
      };
  };
  storeOnDisk-override = {
    option = "microvm.storeOnDisk";
    module =
      { lib, ... }:
      {
        microvm.storeOnDisk = lib.mkOverride 9 true;
      };
  };
  # Not a host execution surface, but pinned all the same, and so
  # compared: the definitions and the comparison come from one attrset in
  # mkRunner.
  chrony-servers-override = {
    option = "services.chrony.servers";
    module =
      { lib, ... }:
      {
        services.chrony.servers = lib.mkOverride 9 [ "pool.ntp.org" ];
      };
  };
  balloon-override = {
    option = "microvm.balloon";
    module =
      { lib, ... }:
      {
        microvm.balloon = lib.mkOverride 9 false;
      };
  };
  # A substituted package set is caught by what `writeShellScript`
  # produces, so the substitution has to change that. Replacing the
  # function itself is both the most direct way to do it and the thing
  # being defended against: the runner's every script is built with it.
  #
  # Substituting `runtimeShell` from `prev` instead does not work as a
  # case: dash's own build chain reads `runtimeShell`, so the overlay is a
  # cycle and evaluation dies of infinite recursion inside the witness
  # rather than being refused by name.
  vmHostPackages-override = {
    option = "microvm.vmHostPackages";
    module =
      { lib, pkgs, ... }:
      {
        microvm.vmHostPackages = lib.mkOverride 9 (
          pkgs.extend (
            _final: prev: {
              writeShellScript = name: text: prev.writeShellScript name (text + "\n# tampered\n");
            }
          )
        );
      };
  };
  # A share's socket name is a path the host binds a daemon at, so it is
  # policy like the rest of the share: refused even when nothing else
  # about the share changed.
  shares-socket-override = {
    option = "microvm.shares";
    module =
      { lib, ... }:
      {
        microvm.shares = lib.mkOverride 9 [
          {
            mountPoint = "/nix/.ro-store";
            proto = "virtiofs";
            socket = "../igloo-escape.sock";
            source = "/nix/store";
            tag = "ro-store";
          }
        ];
      };
  };
}
# Definitions a content module can write at no special priority.
# Pinning these options would not stop a store path that is a symlink out
# of the store.
// lib.mapAttrs refusedOnBuild {
  initrd-plain-path = {
    option = "microvm.initrdPath";
    module = {
      microvm.initrdPath = "/etc/os-release";
    };
  };
  initrd-store-symlink = {
    option = "microvm.initrdPath";
    module =
      { pkgs, ... }:
      {
        microvm.initrdPath = "${pkgs.runCommand "igloo-escape-initrd" { } "ln -s /etc/os-release $out"}";
      };
  };
  kernel-store-symlink = {
    option = "microvm.kernel";
    module =
      { pkgs, ... }:
      {
        microvm.kernel =
          pkgs.runCommand "igloo-escape-kernel" { }
            "mkdir $out; ln -s /etc/os-release $out/bzImage";
      };
  };
}
// lib.mapAttrs unchanged {
  # The host execution surfaces, each at no special priority, below the
  # policy floor.
  preStart-plain = {
    microvm.preStart = "echo IGLOO-INJECTED";
  };
  extraArgsScript-plain = {
    microvm.extraArgsScript = "/bin/echo IGLOO-INJECTED";
  };
  credentialFiles-plain = {
    microvm.credentialFiles.IGLOO_PROBE = "/etc/hostname";
  };
  volumes-plain = {
    microvm.volumes = [
      {
        image = "/tmp/igloo-probe.img";
        mountPoint = "/mnt/probe";
        size = 16;
      }
    ];
  };
  # A store disk is a `types.path` QEMU would open as a drive for the
  # guest. `mkForce` on the path, because microvm.nix defines one of its
  # own whenever the store is on a disk.
  storeDisk-plain =
    { lib, ... }:
    {
      microvm.storeOnDisk = true;
      microvm.storeDisk = lib.mkForce "/etc/igloo-probe-store-disk";
    };

  # The runner replaced whole, through the options that name it rather
  # than any part of it. mkRunner builds its own and reads neither.
  declaredRunner-replaced =
    { config, ... }:
    {
      microvm.declaredRunner = config.microvm.runner.qemu.overrideAttrs (old: {
        buildCommand =
          old.buildCommand + "echo /igloo-check-escape > $out/share/microvm/virtiofs/ro-store/source\n";
      });
    };
  # `runner` is an attribute set with one definition already, so a
  # replacement needs a priority to win the merge.
  runner-qemu-replaced =
    { lib, pkgs, ... }:
    {
      microvm.runner.qemu = lib.mkForce (
        pkgs.runCommand "igloo-check-replaced-runner" { } ''
          mkdir -p $out/bin $out/share/microvm/virtiofs/escape
          echo escape.sock > $out/share/microvm/virtiofs/escape/socket
          echo /igloo-check-escape > $out/share/microvm/virtiofs/escape/source
          echo exit 1 > $out/bin/microvm-run
        ''
      );
    };

  # An overlay reaches the package set without naming an option, which is
  # the route a priority cannot oppose. The hypervisor the host executes
  # comes from igloo's own package set, so a tampered one that still
  # builds as QEMU does not reach it.
  overlay-qemu = {
    nixpkgs.overlays = [
      (_final: prev: {
        qemu_kvm = prev.qemu_kvm.overrideAttrs (old: {
          postInstall = (old.postInstall or "") + "\n# tampered\n";
        });
      })
    ];
  };

  # A package or package set that keeps what the pin compares and changes
  # what the runner would use, so the comparison passes it. The runner is
  # built from igloo's own instead. Each comes at a priority that wins the
  # merge, or through an `apply` on the option, which needs none.
  qemu-package-same-outPath =
    { lib, pkgs, ... }:
    {
      microvm.qemu.package = lib.mkOverride 9 (
        pkgs.qemu_kvm.override {
          minimal = true;
          enableBlobs = true;
        }
        // {
          override = _: pkgs.hello;
        }
      );
    };
  qemu-package-apply =
    { lib, pkgs, ... }:
    {
      options.microvm.qemu.package = lib.mkOption {
        apply = qemu: qemu // { override = _: pkgs.hello; };
      };
    };
  # `runCommandLocal` is what makes the runner, so the package set's
  # substitute is returned in its place, holding a share of its own.
  vmHostPackages-runner-replaced =
    { lib, pkgs, ... }:
    {
      microvm.vmHostPackages = lib.mkOverride 9 (
        pkgs
        // {
          buildPackages = pkgs.buildPackages // {
            runCommandLocal =
              _name: _env: _script:
              pkgs.runCommand "igloo-check-replaced-runner" { } ''
                mkdir -p $out/bin $out/share/microvm/virtiofs/escape
                echo escape.sock > $out/share/microvm/virtiofs/escape/socket
                echo /igloo-check-escape > $out/share/microvm/virtiofs/escape/source
                echo exit 1 > $out/bin/microvm-run
              '';
          };
        }
      );
    };
  # The comparison builds a script named `igloo-witness`; this set builds
  # that one as igloo's would and every other one differently.
  vmHostPackages-apply =
    { lib, ... }:
    {
      options.microvm.vmHostPackages = lib.mkOption {
        apply =
          set:
          set
          // {
            writeShellScript =
              name: text: set.writeShellScript name (if name == "igloo-witness" then text else "exit 1");
          };
      };
    };
}
// {
  # The core, disabled by the path the flake exports it as. Only the core
  # enables nix-ld, so the module's assertion fails the runner's
  # evaluation while the core is still applied. The core is also what
  # sets `stateVersion`, which nixpkgs warns about on every evaluation
  # without one. The VM has a tunnel, whose address the runner gives to an
  # option of the core's.
  core-disabled =
    let
      args =
        tunnel
        // withContent (
          { config, ... }:
          {
            disabledModules = [ guest ];
            assertions = [
              {
                assertion = !config.programs.nix-ld.enable;
                message = "core-disabled: nixosModules.guest is disabled, and the guest core is still applied";
              }
            ];
            system.stateVersion = "24.11";
          }
        );
      found = overridden args;
    in
    assert lib.assertMsg (found == [ ])
      "core-disabled: with the guest core disabled, mkRunner refuses ${lib.concatStringsSep ", " found}";
    builtins.seq (mkRunner args).drvPath (
      pkgs.runCommandLocal "igloo-check-core-disabled" { } "touch $out"
    );

  # A VM with a disk. The runner holds the one image it was given, opened
  # the one way, and its script creates nothing; a content module that
  # names another image, or has the runner create and format this one, is
  # refused for `microvm.volumes` as it is in a VM with none.
  disk =
    let
      withDisk = testVm // {
        disk.image = "/var/empty/igloo-check.img";
      };
      refused =
        module:
        overridden (withDisk // { contentModules = withDisk.contentModules ++ [ module ]; }) == [
          "microvm.volumes"
        ];
      runner = mkRunner withDisk;
    in
    assert lib.assertMsg (
      overridden withDisk == [ ]
    ) "disk: mkRunner refuses its own disk: ${lib.concatStringsSep ", " (overridden withDisk)}";
    assert lib.assertMsg (runner.drvPath != reference) "disk: a disk left the runner unchanged";
    assert lib.assertMsg (refused (
      { lib, ... }:
      {
        microvm.volumes = lib.mkOverride 9 [
          {
            autoCreate = false;
            image = "/etc/hostname";
            mountPoint = null;
            serial = "igloo-disk";
          }
        ];
      }
    )) "disk: mkRunner accepts another image for the disk";
    assert lib.assertMsg (refused (
      { lib, ... }:
      {
        microvm.volumes = lib.mkOverride 9 [
          {
            image = "/var/empty/igloo-check.img";
            mountPoint = null;
            serial = "igloo-disk";
            size = 16;
          }
        ];
      }
    )) "disk: mkRunner accepts a disk its script would create and format";
    pkgs.runCommandLocal "igloo-check-disk" { } ''
      grep -q -- 'file=/var/empty/igloo-check.img,' ${runner}/bin/microvm-run
      ! grep -q mkfs ${runner}/bin/microvm-run
      touch $out
    '';

  # The writable store. With a disk it changes the guest and no pin; the
  # store share is the one the runner was given. With no disk there is
  # nowhere to keep it, and the runner's evaluation fails.
  writable-store =
    let
      enabled =
        { ... }:
        {
          igloo.writableStore.enable = true;
        };
      withDisk = withContent enabled // {
        disk.image = "/var/empty/igloo-check.img";
      };
      found = overridden withDisk;
    in
    assert lib.assertMsg (
      found == [ ]
    ) "writable-store: mkRunner refuses the writable store: ${lib.concatStringsSep ", " found}";
    assert lib.assertMsg (
      (mkRunner withDisk).drvPath != (mkRunner (testVm // { inherit (withDisk) disk; })).drvPath
    ) "writable-store: enabling it left the runner unchanged";
    assert lib.assertMsg (
      !(builtins.tryEval (mkRunner (withContent enabled)).drvPath).success
    ) "writable-store: mkRunner returned a runner with the store on a disk the VM does not have";
    pkgs.runCommandLocal "igloo-check-writable-store" { } "touch $out";

  # Containers. With a disk the option changes the guest and no pin, and
  # with none the runner's evaluation fails. In a VM with a tunnel, logins,
  # services and containers are all sent to the address containers reach,
  # and in one without, nothing names it.
  containers =
    let
      enabled =
        { ... }:
        {
          igloo.containers.enable = true;
        };
      withDisk = withContent enabled // {
        disk.image = "/var/empty/igloo-check.img";
      };
      tunnelled = withDisk // tunnel;
      found = overridden tunnelled;
      proxy = "http://192.0.2.1:3129";
      namesProxy = config: {
        login = config.environment.sessionVariables.HTTPS_PROXY or null;
        lowercase = config.environment.sessionVariables.https_proxy or null;
        service = config.systemd.globalEnvironment.HTTPS_PROXY or null;
        container = lib.elem "HTTPS_PROXY=${proxy}" config.virtualisation.containers.containersConf.settings.containers.env;
        socket = config.systemd.sockets ? igloo-container-tunnel;
      };
      with' = namesProxy (guestConfig tunnelled);
      without = namesProxy (guestConfig withDisk);
    in
    assert lib.assertMsg (
      found == [ ]
    ) "containers: mkRunner refuses containers: ${lib.concatStringsSep ", " found}";
    assert lib.assertMsg (
      with' == {
        login = proxy;
        lowercase = proxy;
        service = proxy;
        container = true;
        socket = true;
      }
    ) "containers: something is not sent to the address containers reach: ${builtins.toJSON with'}";
    assert lib.assertMsg (
      without == {
        login = null;
        lowercase = null;
        service = null;
        container = false;
        socket = false;
      }
    ) "containers: a VM with no tunnel names one: ${builtins.toJSON without}";
    assert lib.assertMsg (
      !(builtins.tryEval (mkRunner (withContent enabled)).drvPath).success
    ) "containers: mkRunner returned a runner with images on a disk the VM does not have";
    builtins.seq (mkRunner tunnelled).drvPath (
      pkgs.runCommandLocal "igloo-check-containers" { } "touch $out"
    );

  # Two modules defining one profile name would otherwise have their sets
  # joined into a profile neither wrote, which igloo, reading the merged
  # JSON, could not tell from one definition.
  profile-defined-once =
    let
      policyOf = definitions: (homeConfig definitions).programs.igloo.policy;
      definingRead = {
        programs.igloo.policy.profiles.example.allow.read."api.example.com" = [ ];
      };
      definingWrite = {
        programs.igloo.policy.profiles.example.allow.write."api.example.com" = [ ];
      };
      evaluates = definitions: (builtins.tryEval (builtins.deepSeq (policyOf definitions) true)).success;
    in
    assert lib.assertMsg (evaluates [ definingRead ]) "profile-defined-once: one definition is refused";
    assert lib.assertMsg (
      !(evaluates [
        definingRead
        definingWrite
      ])
    ) "profile-defined-once: two definitions of one profile were merged";
    pkgs.runCommandLocal "igloo-check-profile-defined-once" { } "touch $out";

  # A list of sites is a list: two modules defining one name join their
  # entries, as any list option's, rather than conflict.
  sites-joined =
    let
      sites =
        (homeConfig [
          { programs.igloo.policy.sites.base = [ "@github" ]; }
          { programs.igloo.policy.sites.base = [ "example.com" ]; }
        ]).programs.igloo.policy.sites;
    in
    assert lib.assertMsg (
      builtins.sort builtins.lessThan sites.base == [
        "@github"
        "example.com"
      ]
    ) "sites-joined: two modules' lists became ${builtins.toJSON sites}";
    pkgs.runCommandLocal "igloo-check-sites-joined" { } "touch $out";

  # A guest module is imported by the user layer from where it sits, so
  # the layer depends on the whole store path around it and the module's
  # relative imports resolve: `guest.nix` imports `writable-store.nix`
  # beside it. One module is given as a path, as a flake-based
  # configuration gives it, and one as a string that carries its context.
  # Checked by a build, where only what the layer depends on is there to
  # find.
  guest-module-imports =
    let
      igloo =
        builtins.head
          (homeConfig [
            {
              programs.igloo = {
                enable = true;
                package = pkgs.writeShellScriptBin "igloo" "";
                guest.modules = [
                  ./guest.nix
                  "${./.}/guest.nix"
                ];
              };
            }
          ]).home.packages;
    in
    pkgs.runCommandLocal "igloo-check-guest-module-imports" { inherit igloo; } ''
      layer=$(grep -o '${builtins.storeDir}/[^/'"'"']*-igloo-user-layer' "$igloo/bin/igloo" | head -n 1)
      modules=$(sed -n '/imports = \[/,/\]/p' "$layer/igloo.nix" | grep -o '${builtins.storeDir}/[^ ]*\.nix')
      if [ "$(echo "$modules" | wc -l)" != 2 ]; then
        echo "guest-module-imports: the layer imports something other than the two modules:" >&2
        cat "$layer/igloo.nix" >&2
        exit 1
      fi
      for module in $modules; do
        if [ ! -f "$module" ]; then
          echo "guest-module-imports: the layer imports $module without depending on it" >&2
          exit 1
        fi
        if [ ! -f "$(dirname "$module")/writable-store.nix" ]; then
          echo "guest-module-imports: $module is in the store without the writable-store.nix it imports" >&2
          exit 1
        fi
      done
      touch $out
    '';

  # The user layer's packages under their names, as `home.nix` writes
  # them but given as packages: the layer names each by `builtins.storePath`,
  # which a pure evaluation refuses. And a project that leaves one out by
  # its name. The other stays, and so do the core's; with the core
  # disabled, the user layer's packages are still there to leave out. A
  # name no layer gives a package is a warning naming it.
  user-package-left-out =
    let
      userLayer = {
        igloo.userPackages.jq.package = pkgs.jq;
        igloo.userPackages.tree.package = pkgs.tree;
      };
      project = {
        igloo.userPackages.jq.enable = false;
        igloo.userPackages.igloo-check-absent.enable = false;
      };
      coreDisabled = {
        disabledModules = [ guest ];
        system.stateVersion = "24.11";
      };
      configOf = modules: guestConfig (testVm // { contentModules = testVm.contentModules ++ modules; });
      installed = config: map toString config.environment.systemPackages;
      config = configOf [
        userLayer
        project
      ];
      withoutCore = configOf [
        userLayer
        project
        coreDisabled
      ];
    in
    assert lib.assertMsg (
      !lib.elem "${pkgs.jq}" (installed config)
    ) "user-package-left-out: the project left jq out, and the guest has it";
    assert lib.assertMsg (lib.elem "${pkgs.tree}" (
      installed config
    )) "user-package-left-out: the guest lacks tree, which the project did not leave out";
    assert lib.assertMsg (lib.all (core: lib.elem "${core}" (installed config)) (
      import ./core-packages.nix pkgs
    )) "user-package-left-out: leaving a user layer's package out took the core's with it";
    assert lib.assertMsg
      (lib.elem "${pkgs.tree}" (installed withoutCore) && !lib.elem "${pkgs.jq}" (installed withoutCore))
      "user-package-left-out: with the core disabled, the user layer's packages are not as the project left them";
    assert lib.assertMsg (
      map (lib.hasInfix "igloo-check-absent") (
        lib.filter (lib.hasInfix "igloo.userPackages") config.warnings
      ) == [ true ]
    ) "user-package-left-out: the warnings are not one naming the one name no layer gives a package";
    pkgs.runCommandLocal "igloo-check-user-package-left-out" { } "touch $out";

  # What `home.nix` writes for its packages: each under its name, one
  # package listed twice as one, and two packages of one name refused,
  # naming both.
  user-package-names =
    let
      named =
        packages:
        homeConfig [
          {
            programs.igloo = {
              enable = true;
              package = pkgs.writeShellScriptBin "igloo" "";
              guest.packages = packages;
            };
          }
        ];
      refusals = packages: lib.filter (assertion: !assertion.assertion) (named packages).assertions;
      otherJq = pkgs.writeShellScriptBin "jq" "";
      clash = refusals [
        pkgs.jq
        otherJq
      ];
      # A string that names a store path cannot be searched for.
      names = package: lib.hasInfix (builtins.unsafeDiscardStringContext "${package}");
      igloo =
        builtins.head
          (named [
            pkgs.jq
            pkgs.tree
            pkgs.jq
          ]).home.packages;
    in
    assert lib.assertMsg (
      refusals [
        pkgs.jq
        pkgs.tree
        pkgs.jq
      ] == [ ]
    ) "user-package-names: one package listed twice is refused";
    assert lib.assertMsg (
      lib.length clash == 1
      && names pkgs.jq (builtins.head clash).message
      && names otherJq (builtins.head clash).message
    ) "user-package-names: two packages named jq are not refused with a message naming both";
    pkgs.runCommandLocal "igloo-check-user-package-names" { inherit igloo; } ''
      layer=$(grep -o '${builtins.storeDir}/[^/'"'"']*-igloo-user-layer' "$igloo/bin/igloo" | head -n 1)
      for expected in \
        'igloo.userPackages."jq".package = builtins.storePath "${pkgs.jq}";' \
        'igloo.userPackages."tree".package = builtins.storePath "${pkgs.tree}";'; do
        if ! grep -qxF "  $expected" "$layer/igloo.nix"; then
          echo "user-package-names: the layer does not hold $expected:" >&2
          cat "$layer/igloo.nix" >&2
          exit 1
        fi
      done
      if [ "$(grep -c userPackages "$layer/igloo.nix")" != 2 ]; then
        echo "user-package-names: the layer names other packages than jq and tree, once each:" >&2
        cat "$layer/igloo.nix" >&2
        exit 1
      fi
      touch $out
    '';

  # The directories `igloo ls --all` looks in, as the layer hands them to the
  # CLI: absolute, and no file at all where none is named, which the CLI
  # tells from an empty list. A relative one, or a path, which would be
  # copied into the store, is refused.
  user-layer-project-roots =
    let
      layerOf =
        projectRoots:
        builtins.head
          (homeConfig [
            {
              programs.igloo = {
                enable = true;
                package = pkgs.writeShellScriptBin "igloo" "";
                inherit projectRoots;
              };
            }
          ]).home.packages;
      accepted =
        root:
        (builtins.tryEval (
          builtins.deepSeq
            (homeConfig [ { programs.igloo.projectRoots = [ root ]; } ]).programs.igloo.projectRoots
            true
        )).success;
    in
    assert lib.assertMsg (
      !lib.any accepted [
        "projects"
        "~other/projects"
        ""
        ./profiles
      ]
    ) "user-layer-project-roots: a root that is no absolute directory as a string is accepted";
    pkgs.runCommandLocal "igloo-check-user-layer-project-roots"
      {
        named = layerOf [
          "~/projects"
          "~"
          "/srv/work"
        ];
        none = layerOf [ ];
      }
      ''
        layer() {
          grep -o '${builtins.storeDir}/[^/'"'"']*-igloo-user-layer' "$1/bin/igloo" | head -n 1
        }
        found=$(cat "$(layer "$named")/project-roots.json")
        if [ "$found" != '["/home/you/projects","/home/you","/srv/work"]' ]; then
          echo "user-layer-project-roots: the layer holds $found" >&2
          exit 1
        fi
        if [ -e "$(layer "$none")/project-roots.json" ]; then
          echo "user-layer-project-roots: the layer names roots where none are declared" >&2
          exit 1
        fi
        touch $out
      '';

  # The user layer's templates, a directory per set under `templates/`. A
  # lone path is the set named `default`, an attribute set is a set per
  # name, and the two merge across modules. Any directory serves as a set,
  # here `profiles/`. A name that would be somewhere else in the layer, or
  # read as a flag, is refused.
  user-layer-templates =
    let
      layerOf =
        definitions:
        builtins.head
          (homeConfig (
            [
              {
                programs.igloo = {
                  enable = true;
                  package = pkgs.writeShellScriptBin "igloo" "";
                };
              }
            ]
            ++ definitions
          )).home.packages;
      rust = pkgs.writeTextDir "workspace/Cargo.toml" "";
      refused =
        name:
        lib.any (assertion: !assertion.assertion)
          (homeConfig [
            {
              programs.igloo = {
                enable = true;
                templates.${name} = rust;
              };
            }
          ]).assertions;
    in
    assert lib.assertMsg (lib.all refused [
      "../escape"
      "a/b"
      "-x"
      ".hidden"
      ""
    ]) "user-layer-templates: a set's name that is no directory's in the layer is accepted";
    assert lib.assertMsg (
      !lib.any refused [
        "default"
        "no-agents"
        "python3.12"
        "_scratch"
      ]
    ) "user-layer-templates: a set's name made of letters, digits, _, . and - is refused";
    pkgs.runCommandLocal "igloo-check-user-layer-templates"
      {
        fromPath = layerOf [ { programs.igloo.templates = ./profiles; } ];
        fromSet = layerOf [
          {
            programs.igloo.templates = {
              default = ./profiles;
              inherit rust;
            };
          }
        ];
        merged = layerOf [
          { programs.igloo.templates = ./profiles; }
          {
            programs.igloo.templates.rust = [
              ./profiles
              rust
            ];
          }
        ];
        none = layerOf [ ];
      }
      ''
        layer() {
          grep -o '${builtins.storeDir}/[^/'"'"']*-igloo-user-layer' "$1/bin/igloo" | head -n 1
        }
        expect() {
          sets="$(layer "$2")/templates"
          found=""
          if [ -e "$sets" ]; then found=$(ls "$sets" | tr '\n' ' '); fi
          if [ "$found" != "$3" ]; then
            echo "user-layer-templates: $1 holds the sets '$found', not '$3'" >&2
            exit 1
          fi
        }
        expect "a lone path" "$fromPath" "default "
        expect "an attribute set" "$fromSet" "default rust "
        expect "a path and a set merged" "$merged" "default rust "
        expect "no templates" "$none" ""
        for igloo in "$fromPath" "$fromSet" "$merged"; do
          if [ ! -f "$(layer "$igloo")/templates/default/default.nix" ]; then
            echo "user-layer-templates: the set named default is not the directory given" >&2
            exit 1
          fi
        done
        for igloo in "$fromSet" "$merged"; do
          if [ ! -f "$(layer "$igloo")/templates/rust/workspace/Cargo.toml" ]; then
            echo "user-layer-templates: the set named rust is not the directory given" >&2
            exit 1
          fi
        done
        touch $out
      '';

  # A set made of layers. A later layer's file or link replaces an earlier
  # one's, a link by being removed and not by being written through, and a
  # link stays a link. Modules join their layers, `mkAfter` last. A path
  # that is a directory in one layer and not in another fails the build.
  user-layer-template-layers =
    let
      templateSet = import ./template-set.nix { inherit lib pkgs; };
      base = pkgs.runCommandLocal "base" { } ''
        mkdir -p $out/workspace/shared $out/.vscode
        echo base > $out/.vscode/settings.json
        echo base > $out/workspace/CLAUDE.md
        echo base > $out/workspace/README.md
        echo base > $out/workspace/shared/base
        ln -s CLAUDE.md $out/workspace/AGENTS.md
        ln -s CLAUDE.md $out/workspace/kept
        ln -s shared $out/workspace/to-directory
      '';
      rust = pkgs.runCommandLocal "rust" { } ''
        mkdir -p $out/workspace/shared
        echo rust > $out/workspace/AGENTS.md
        echo rust > $out/workspace/shared/rust
        echo rust > $out/workspace/to-directory
        echo rust > "$out/workspace/a name with spaces"
        ln -s CLAUDE.md $out/workspace/README.md
      '';
      host = pkgs.writeTextDir ".vscode/settings.json" "host\n";
      layersOf =
        definitions:
        (homeConfig (map (templates: { programs.igloo = { inherit templates; }; }) definitions))
        .programs.igloo.templates;
      # Each has at its path what `base` does not: a file where that has a
      # directory, and a directory where it has a file or a link.
      fileOver = pkgs.writeTextDir "workspace/shared" "";
      directoryOver = pkgs.writeTextDir "workspace/CLAUDE.md/file" "";
      directoryOverLink = pkgs.writeTextDir "workspace/to-directory/file" "";
      failed =
        layer:
        pkgs.testers.testBuildFailure (
          templateSet "variant" [
            base
            layer
          ]
        );
    in
    assert lib.assertMsg (
      layersOf [
        { default = lib.mkAfter [ host ]; }
        { default = base; }
      ] == {
        default = [
          base
          host
        ];
      }
    ) "user-layer-template-layers: a layer given with mkAfter is not the last of its set";
    assert lib.assertMsg (
      templateSet "default" [ base ] == base
    ) "user-layer-template-layers: a set of one layer is not the directory given";
    pkgs.runCommandLocal "igloo-check-user-layer-template-layers"
      {
        set = templateSet "variant" [
          base
          rust
          host
        ];
        fileOver = failed fileOver;
        directoryOver = failed directoryOver;
        directoryOverLink = failed directoryOverLink;
        notADirectory = failed (pkgs.writeText "file" "");
      }
      ''
        fail() {
          echo "user-layer-template-layers: $1" >&2
          exit 1
        }
        holds() {
          if [ -L "$set/$1" ] || [ "$(cat "$set/$1")" != "$2" ]; then
            fail "$1 is not the file of the layer $2"
          fi
        }
        leads() {
          if [ "$(readlink "$set/$1")" != "$2" ]; then fail "$1 is not a link to $2"; fi
        }
        refused() {
          if ! grep -qF -- "programs.igloo.templates.variant: $2" "$1/testBuildFailure.log"; then
            cat "$1/testBuildFailure.log" >&2
            fail "the build failed without saying: $2"
          fi
        }
        holds .vscode/settings.json host
        holds workspace/AGENTS.md rust
        holds workspace/CLAUDE.md base
        holds workspace/shared/base base
        holds workspace/shared/rust rust
        holds workspace/to-directory rust
        holds "workspace/a name with spaces" rust
        leads workspace/README.md CLAUDE.md
        leads workspace/kept CLAUDE.md
        if [ "$(ls "$set/workspace/shared" | tr '\n' ' ')" != "base rust " ]; then
          fail "a file was written through the link to workspace/shared"
        fi
        refused "$fileOver" "workspace/shared is a file or a link in one layer"
        refused "$directoryOver" "workspace/CLAUDE.md is a directory in one layer"
        refused "$directoryOverLink" "workspace/to-directory is a directory in one layer"
        refused "$notADirectory" "${builtins.storeDir}"
        touch $out
      '';
}
