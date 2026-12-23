# Podman in the guest, answering to `docker` as well, with its images on the
# guest's disk and a way out for what runs in a container.
#
# The guest's only way out is the tunnel, on its own loopback. A container
# on a bridge network, as every build step and compose service is, has a
# loopback of its own and does not reach it there. So the tunnel gets a
# second address, one a container reaches through its gateway as it would
# any other, and the proxy variables name that one: it means the same in
# the guest and in a container, and podman copies them from one to the
# other.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.igloo.containers;

  state = "/persist/containers";

  # In TEST-NET-1, set aside for documentation, so neither a public host nor
  # a network a container engine picks for itself has it.
  address = "192.0.2.1";
  listen = "${address}:3129";

  # The guest's own bundle, which holds the broker's authority where there
  # is one. At a path of igloo's rather than the distribution's: a mount
  # there cannot be renamed over, which is how Debian's `ca-certificates`
  # installs its own, so installing it in a build would fail.
  bundle = "/run/igloo/ca-certificates.crt";

  # Only what is defined for the guest is given to a container.
  proxyEnv =
    let
      env = config.systemd.globalEnvironment;
    in
    lib.concatMap (name: lib.optional (env.${name} or null != null) "${name}=${toString env.${name}}") [
      "HTTPS_PROXY"
      "https_proxy"
      "NO_PROXY"
      "no_proxy"
      "NODE_USE_ENV_PROXY"
    ];
in
{
  options.igloo.containers = {
    enable = lib.mkEnableOption ''
      podman in the guest, as `podman` and as `docker`, with
      `docker compose` and Docker's socket. Images, containers and volumes
      are kept on the guest's disk, and containers reach the network
      through the tunnel, as the guest does. Needs the VM to have a disk
    '';

    tunnel = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      internal = true;
      description = ''
        The address and port the tunnel has in the guest, or null for a VM
        with none. `mkRunner` sets it.
      '';
    };
  };

  config = lib.mkIf cfg.enable (
    lib.mkMerge [
      {
        assertions = [
          {
            assertion = config.fileSystems ? "/persist";
            message = "igloo.containers keeps images on the guest's disk, and this VM has none: set `disk` in its policy.";
          }
        ];

        virtualisation.podman = {
          enable = true;
          dockerCompat = true;
          dockerSocket.enable = true;
          defaultNetwork.settings.dns_enabled = true;
        };
        environment.systemPackages = [ pkgs.podman-compose ];

        virtualisation.containers = {
          # A name with no registry is Docker Hub's, as it is to docker.
          registries.settings.unqualified-search-registries = lib.mkDefault [ "docker.io" ];

          storage.rootful.settings.storage = {
            graphroot = "${state}/storage";
            runroot = "/run/containers/storage";
          };

          containersConf.rootful.settings = {
            # Layers are written here as they are downloaded. The default is
            # /var/tmp, which is the guest's memory.
            engine.image_copy_tmp_dir = "${state}/tmp";
            # Containers outlive a stop, and one does not start without the
            # definition of the network it was made on.
            network.network_config_dir = "${state}/networks";
          };

          containersConf.settings.containers = {
            volumes = [ "/etc/ssl/certs/ca-certificates.crt:${bundle}:ro" ];
            # Podman's command line copies the guest's proxy variables into a
            # container, and its socket does not.
            env =
              proxyEnv
              ++ lib.optionals (config.security.pki.certificates != [ ]) [
                "SSL_CERT_FILE=${bundle}"
                "NODE_EXTRA_CA_CERTS=${bundle}"
              ];
          };
        };

        systemd.tmpfiles.rules = [
          "d ${state} 0700 root root -"
          "d ${state}/networks 0755 root root -"
          # Emptied at boot of what an interrupted download left.
          "D ${state}/tmp 0700 root root -"
          "L+ ${state}/networks/podman.json - - - - /etc/containers/networks/podman.json"
        ];
      }

      (lib.mkIf (cfg.tunnel != null) (
        let
          # Over the runner's own definition, and under a `mkForce`.
          proxy = lib.mkOverride 90 "http://${listen}";
          variables = {
            HTTPS_PROXY = proxy;
            https_proxy = proxy;
          };
        in
        {
          environment.sessionVariables = variables;
          systemd.globalEnvironment = variables;

          systemd.sockets.igloo-container-tunnel = {
            description = "The tunnel, at an address containers reach";
            wantedBy = [ "sockets.target" ];
            socketConfig = {
              ExecStartPre = "${pkgs.iproute2}/bin/ip address replace ${address}/32 dev lo";
              ListenStream = listen;
            };
          };
          systemd.services.igloo-container-tunnel = {
            description = "The tunnel, at an address containers reach";
            serviceConfig.ExecStart = "${config.systemd.package}/lib/systemd/systemd-socket-proxyd ${cfg.tunnel}";
          };
        }
      ))
    ]
  );
}
