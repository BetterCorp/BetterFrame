(() => {
  const setup = document.getElementById("windows-ca-setup");
  const tenant = setup?.dataset.tenantId;
  if (!tenant || !/^[a-z0-9-]{1,128}$/i.test(tenant)) return;

  const input = document.getElementById("ca-coordinator");
  const error = document.getElementById("ca-coordinator-error");
  const commands = document.getElementById("ca-setup-commands");
  const powershell = document.getElementById("ca-setup-powershell");
  const msi = document.getElementById("ca-setup-msi");

  function updateCommands() {
    const value = input.value.trim();
    let approval = "";
    try {
      const url = new URL(value);
      if (value.toLowerCase().startsWith("https://") && !url.username && !url.password
          && url.pathname === "/" && !url.search && !url.hash
          && /^[a-z0-9.:[\]-]+$/i.test(url.hostname)
          && url.hostname !== "your-kiosk-coordinator") {
        approval = url.origin + "|" + tenant;
      }
    } catch {
      // The input may be blank or incomplete while the administrator edits it.
    }
    error.hidden = Boolean(approval);
    commands.hidden = !approval;
    powershell.textContent = approval ? String.raw`$path = 'HKLM:\SOFTWARE\BetterCorp\BetterFrame\TrustedCAs'
New-Item -Path $path -Force | Out-Null
New-ItemProperty -Path $path -Name Coordinator -PropertyType String -Value '${approval}' -Force` : "";
    msi.textContent = approval ? `"BF_TRUSTED_CA_COORDINATOR=${approval}"` : "";
  }

  input.value = location.protocol === "https:" ? location.origin : "";
  input.addEventListener("input", updateCommands);
  updateCommands();
})();
