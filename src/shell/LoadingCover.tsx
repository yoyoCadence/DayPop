/**
 * The start-up screen's look for a wait that starts after it is gone — DP-266.
 *
 * index.html's `#boot` covers the first load and is removed once there is a
 * screen. A later load still has to wait: most often a sign-in that supabase-js
 * confirms after the 8-second start-up deadline, when the confirmed account
 * replaces the cached one and loads afresh. Showing the same hopping mark there
 * keeps a bare "載入中…" page from flashing between two calendars. Same
 * markup and styles as `#boot` (src/shell/boot.css), without the id that the
 * start-up code and e2e helpers look for.
 */
export function LoadingCover() {
  return (
    <div className="dp-boot" role="status" aria-label="日蹦載入中">
      <div className="dp-boot-card">
        <div className="dp-boot-stage" aria-hidden="true">
          <img className="dp-boot-icon" src={`${import.meta.env.BASE_URL}icons/daypop.svg`} alt="" width="76" height="76" />
          <div className="dp-boot-shadow" />
        </div>
        <div className="dp-boot-name">日蹦 DayPop</div>
        <div className="dp-boot-lines" aria-hidden="true">
          <span>翻開今天的手帳…</span><span>削好鉛筆…</span><span>貼上今天的貼圖…</span><span>叫醒夥伴…</span>
        </div>
        <div className="dp-boot-slow">載入比平常久，請確認網路後重新整理</div>
      </div>
    </div>
  );
}
