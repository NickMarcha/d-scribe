// Points the download links at the latest installer, shows the SmartScreen note after a click, and
// shows the Linux downloads when the release has them.
(async () => {
  const links = document.querySelectorAll(".download-link");
  const notice = document.querySelector(".smartscreen");
  links.forEach((a) =>
    a.addEventListener("click", () => {
      notice.hidden = false;
    }),
  );
  try {
    const res = await fetch("https://api.github.com/repos/NickMarcha/d-scribe/releases/latest");
    if (!res.ok) return;
    const release = await res.json();
    const linux = document.querySelector(".linux-downloads");
    for (const a of linux.querySelectorAll("a")) {
      const file = release.assets.find((f) => f.name.endsWith(a.dataset.file));
      if (file) {
        a.href = file.browser_download_url;
        linux.hidden = false;
      }
    }
    const asset = release.assets.find((a) => a.name.endsWith("-setup.exe"));
    if (!asset) return;
    links.forEach((a) => (a.href = asset.browser_download_url));
    const size = Math.round(asset.size / 1024 ** 2);
    document.querySelector(".version").textContent = `Version ${release.tag_name.replace(/^app-v/, "")}, ${size} MB`;
  } catch {
    // Keep the link to the releases page.
  }
})();
