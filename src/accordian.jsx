import { useState, useEffect, useRef } from "react";

const AFTER_CODE = `class Remake
  def run
    current_release.retire
    package_json.unset_bad_release
    package_json.save

    repo.commit_dirty_files unless no_git?

    next_release = current_release.next
    next_release.build
    databases.each(&:backup)
    package_json.set_release(next_release)

    return if no_git?

    repo.add("package.json")
    repo.commit("release #{next_release.label}")
    repo.tag(next_release.label)
    repo.tag("latest", force: true)
    repo.push
  end
end`;

const BEFORE_SECTIONS = [
  {
    label: "Setup & package.json",
    lines: `class MakeV4
  STAMP_PREFIX_PATTERN = /\\A(\\d{14})\\./
  ARCHIVED_APP_PATTERN = /\\A\\d{14}\\.CodeHiiro-r.+\\.app\\.(?:zip|tar\\.gz)\\z/
  PREV_APP_PATTERN = /\\A\\d{14}\\.CodeHiiro-prev\\.app\\z/
  SQLITE_TARGZ_PATTERN = /\\A\\d{14}\\..+\\.tar\\.gz\\z/
  SQLITE_SNAPSHOT_PATTERN = /\\A\\d{14}\\..+\\.sqlite\\z/

  def self.call(...)
    new(...).call
  end

  def initialize(repo_root: Pathname.new(__dir__).join("..").realpath, no_git: false)
    @repo_root = Pathname.new(repo_root)
    @no_git = no_git
  end

  # Everything happens here, in order, with temp variables doing the work.
  def call
    Dir.chdir(@repo_root)

    # --- read + mutate package.json inline ---
    package_json_path = @repo_root.join("package.json")
    pkg = JSON.parse(package_json_path.read)
    release_number = pkg.fetch("release_number")
    release_sha = pkg.fetch("release_sha")
    release_bad = pkg["release_bad"] == true

    if release_bad
      pkg.delete("release_bad")
      package_json_path.write(JSON.pretty_generate(pkg) + "\\n")
      puts "Cleared release_bad marker from package.json."
    end`
  },
  {
    label: "Archive current app",
    lines: `    # --- archive the current app ---
    current_app_path = @repo_root.join("release/CodeHiiro.app")
    if File.exist?(current_app_path)
      if release_bad
        FileUtils.rm_rf(current_app_path)
        puts "Deleted bad old app: release/CodeHiiro.app"
      else
        FileUtils.mkdir_p(@repo_root.join("release/old"))
        app_stamp = File.mtime(current_app_path).strftime("%Y%m%d%H%M%S")
        archived_app = @repo_root.join(
          "release/old/#{app_stamp}.CodeHiiro-r#{release_number}-#{release_sha[0, 8]}.app"
        )
        archived_zip = Pathname.new("#{archived_app}.zip")

        FileUtils.mv(current_app_path, archived_app)
        FileUtils.rm_f(archived_zip)
        run("ditto", "-c", "-k", "--keepParent", archived_app.to_s, archived_zip.to_s)
        FileUtils.rm_rf(archived_app)
        puts "Archived old app: CodeHiiro.app -> #{archived_zip.relative_path_from(@repo_root)}"
        # pass the temp we just built into a helper that needs it
        prune_oldest_release_old_backup_for(archived_zip.to_s)
      end
    end`
  },
  {
    label: "Git commit + changelog",
    lines: `    # --- commit working tree ---
    if @no_git
      puts "Skipping git commit (--no-git)."
    else
      run(@repo_root.join("scripts/smart-commit.sh").to_s)
    end

    # --- build the changelog using temps from way up above ---
    puts "Updating CHANGELOG.md..."
    last_release_tag = "r#{release_number}"
    commits_output = if git_rev_parse(last_release_tag)
      git_log_range("#{last_release_tag}..HEAD")
    else
      git_log_range("#{release_sha}..HEAD") ||
        run("git", "log", "--oneline", "-20", capture: true).first.strip
    end

    new_release_number = release_number + 1
    formatted_commits = commit_lines_to_changelog(commits_output.to_s)
    changelog_entry = ["## r#{new_release_number}", nil, formatted_commits].join("\\n")
    changelog_path = @repo_root.join("CHANGELOG.md")

    if changelog_path.exist? && !changelog_path.zero?
      existing = changelog_path.read
      changelog_path.write("#{changelog_entry}\\n\\n#{existing}\\n")
    else
      changelog_path.write("# Changelog\\n\\n#{changelog_entry}\\n")
    end

    run("git", "add", "CHANGELOG.md") unless @no_git`
  },
  {
    label: "Build desktop app",
    lines: `    # --- build desktop app ---
    puts "Building desktop app..."
    current_sha, = run("git", "rev-parse", "HEAD", capture: true)
    current_sha = current_sha.strip

    Dir.glob(@repo_root.join("release/T3-Code-*.zip").to_s).each  { |p| FileUtils.rm_f(p) }
    Dir.glob(@repo_root.join("release/T3-Code-*.dmg").to_s).each  { |p| FileUtils.rm_f(p) }
    Dir.glob(@repo_root.join("release/T3-Code-*.blockmap").to_s).each { |p| FileUtils.rm_f(p) }

    run("bun", "run", "dist:desktop:dmg:arm64")

    run("pkill", "-f", "T3 Code",        allow_failure: true)
    run("pkill", "-f", "Electron Helper", allow_failure: true)
    run("pkill", "-f", "Electron",        allow_failure: true)

    # --- extract .app from the zip ---
    puts "Extracting .app from release zip..."
    zip_file = Dir.glob(@repo_root.join("release/T3-Code-*-arm64.zip").to_s)
                  .max_by { |path| File.mtime(path) }
    if zip_file.nil?
      warn "ERROR: No arm64 zip found in release/ after build"
      exit 1
    end

    run("unzip", "-o", zip_file, "-d", @repo_root.join("release").to_s)

    found_app = nil
    Dir.glob(@repo_root.join("release/*.app").to_s).sort.each do |app|
      next unless File.exist?(app)
      next if app == current_app_path.to_s
      FileUtils.mv(app, current_app_path)
      found_app = current_app_path.to_s
      break
    end

    if found_app.nil?
      warn "ERROR: Failed to extract .app from #{zip_file}"
      exit 1
    end

    Dir.glob(@repo_root.join("release/T3-Code-*.zip").to_s).each  { |p| FileUtils.rm_f(p) }
    Dir.glob(@repo_root.join("release/T3-Code-*.dmg").to_s).each  { |p| FileUtils.rm_f(p) }
    Dir.glob(@repo_root.join("release/T3-Code-*.blockmap").to_s).each { |p| FileUtils.rm_f(p) }`
  },
  {
    label: "Backup DB + write metadata",
    lines: `    # --- backup db, threading the snapshot through helpers ---
    before_db_backup = snapshot_release_old_files
    run(@repo_root.join("scripts/backup-db.sh").to_s)
    compress_new_release_old_sqlite_backups(before_db_backup)
    prune_new_release_old_backups(before_db_backup)

    # --- write release metadata back into pkg ---
    pkg = JSON.parse(package_json_path.read)
    pkg["release_number"] = new_release_number
    pkg["release_sha"] = current_sha
    package_json_path.write(JSON.pretty_generate(pkg) + "\\n")`
  },
  {
    label: "Git tag + push",
    lines: `    # --- finalize git, using temps from the very top ---
    if @no_git
      puts "Build complete (--no-git: skipped commits, tag, and push)."
    else
      run("git", "add", "package.json")
      run("git", "commit", "-m", "release r#{new_release_number} (#{current_sha[0, 8]})")

      if new_release_number < 166
        run("git", "tag", "-f", "r#{new_release_number}")
      else
        run("git", "tag", "r#{new_release_number}")
      end

      if git_rev_parse("latest")
        run("git", "tag", "-d", "latest")
        run("git", "push", "origin", ":refs/tags/latest", allow_failure: true)
      end
      run("git", "tag", "latest")

      run("git", "push", "origin", "main", "--tags")
      puts "Release r#{new_release_number} complete (sha: #{current_sha[0, 8]})"
    end

    new_release_number
  end`
  },
  {
    label: "Private helpers (subroutines, no objects)",
    lines: `  private

  # The helpers below are not really "objects with behavior" — they are just
  # subroutines that operate on whatever temp variables \`call\` decided to hand
  # them. Each one takes the data it needs as an argument because there is no
  # shared object state to lean on.

  def commit_lines_to_changelog(commits_output)
    commits_output.lines.map do |line|
      stripped = line.strip
      next if stripped.empty?
      sha, rest = stripped.split(/\\s+/, 2)
      rest ? "- \`#{sha}\` #{rest}" : "- \`#{sha}\`"
    end.compact.join("\\n")
  end

  def snapshot_release_old_files
    Dir.glob(@repo_root.join("release/old/*").to_s, File::FNM_DOTMATCH)
      .reject { |path| [".", ".."].include?(File.basename(path)) }
      .sort
  end

  def release_old_file_key(file_name)
    case file_name
    when ARCHIVED_APP_PATTERN  then "CodeHiiro.app.zip"
    when PREV_APP_PATTERN      then "CodeHiiro.app"
    when SQLITE_TARGZ_PATTERN  then file_name.sub(STAMP_PREFIX_PATTERN, "").sub(/\\.tar\\.gz\\z/, ".sqlite")
    when SQLITE_SNAPSHOT_PATTERN then file_name.sub(STAMP_PREFIX_PATTERN, "")
    else file_name
    end
  end

  def prune_oldest_release_old_backup_for(new_backup_path)
    return unless File.exist?(new_backup_path)
    new_key = release_old_file_key(File.basename(new_backup_path))
    oldest_path = nil; oldest_key = nil
    snapshot_release_old_files.each do |candidate|
      next unless File.exist?(candidate)
      next if candidate == new_backup_path
      next unless release_old_file_key(File.basename(candidate)) == new_key
      candidate_sort_key = release_old_sort_key(candidate)
      if oldest_path.nil? || candidate_sort_key < oldest_key
        oldest_path = candidate; oldest_key = candidate_sort_key
      end
    end
    return if oldest_path.nil?
    FileUtils.rm_rf(oldest_path)
    puts "Deleted oldest backup for #{new_key}: #{oldest_path}"
  end

  def compress_sqlite_release_old_backup(sqlite_path)
    return unless File.file?(sqlite_path)
    backup_dir  = File.dirname(sqlite_path)
    backup_name = File.basename(sqlite_path)
    compressed_path = "#{sqlite_path.delete_suffix(".sqlite")}.tar.gz"
    if File.exist?(compressed_path)
      FileUtils.rm_f(sqlite_path)
      return
    end
    run("tar", "-czf", compressed_path, "-C", backup_dir, backup_name)
    FileUtils.rm_f(sqlite_path)
  end

  def compress_new_release_old_sqlite_backups(before_snapshot)
    after_snapshot = snapshot_release_old_files
    (after_snapshot - before_snapshot).each do |path|
      compress_sqlite_release_old_backup(path) if File.basename(path) =~ SQLITE_SNAPSHOT_PATTERN
    end
  end

  def prune_new_release_old_backups(before_snapshot)
    (snapshot_release_old_files - before_snapshot).each do |path|
      prune_oldest_release_old_backup_for(path)
    end
  end

  def git_rev_parse(ref)
    output, success = run("git", "rev-parse", ref, capture: true, allow_failure: true)
    return nil unless success
    output.lines.last&.strip
  end

  def git_log_range(range)
    output, success = run("git", "log", "--oneline", range, capture: true, allow_failure: true)
    return nil unless success
    output.strip
  end

  def run(*command, allow_failure: false, capture: false)
    if capture
      output, status = Open3.capture2e(*command, chdir: @repo_root.to_s)
      raise "Command failed: #{command.join(' ')}\\n#{output}" if !status.success? && !allow_failure
      [output, status.success?]
    else
      success = system(*command, chdir: @repo_root.to_s)
      raise "Command failed: #{command.join(' ')}" if !success && !allow_failure
      success
    end
  end
end

MakeV4.call(no_git: ARGV.include?("--no-git")) if __FILE__ == $PROGRAM_NAME`
  },
];

const NAMING_TIERS = [
  {
    tier: "Tier 1",
    label: "What it does",
    code: "def build_path\ndef get_path\ndef compute_path",
    problem: "Every method 'does' something. You must open the body to learn which path, for what, and why. The name carries almost no signal.",
    color: "#ef4444",
    icon: "✗"
  },
  {
    tier: "Tier 2",
    label: "How it does it",
    code: "def swap_sqlite_suffix_for_targz",
    problem: "Now the name describes the mechanism — and welds you to it. When .tar.gz becomes .zip, the name becomes a lie. Every caller reads like it's doing suffix-surgery when it just wanted a path.",
    color: "#f59e0b",
    icon: "~"
  },
  {
    tier: "Tier 3",
    label: "The final product",
    code: "def compressed_backup_path",
    problem: "The caller writes db.compressed_backup_path and it reads like the thing itself. You never need to know how it was derived. If internals change wholesale, the name still tells the whole truth.",
    color: "#10b981",
    icon: "✓"
  }
];

const SLIDES = [
  { id: "title", component: "TitleSlide" },
  { id: "after", component: "AfterSlide" },
  { id: "plato", component: "PlatoSlide" },
  { id: "naming", component: "NamingSlide" },
  { id: "before", component: "BeforeSlide" },
  { id: "contrast", component: "ContrastSlide" },
  { id: "insight", component: "InsightSlide" },
];

function CodeBlock({ code, highlight, dimmed, label, labelColor }) {
  const lines = code.split("\n");
  return (
    <div style={{ fontFamily: "'JetBrains Mono', 'Fira Code', monospace", fontSize: "13px", lineHeight: "1.7" }}>
      {label && (
        <div style={{ color: labelColor || "#6b7280", fontSize: "11px", letterSpacing: "0.12em", textTransform: "uppercase", marginBottom: "8px", fontFamily: "system-ui" }}>
          {label}
        </div>
      )}
      <pre style={{ margin: 0, padding: "20px 24px", background: "#0a0a0a", borderRadius: "4px", border: "1px solid #1f1f1f", overflowX: "auto", opacity: dimmed ? 0.35 : 1, transition: "opacity 0.4s", textAlign: "left" }}>
        {lines.map((line, i) => (
          <div key={i} style={{ color: highlight && highlight.includes(i) ? "#f59e0b" : "#d4d4d4" }}>
            {line || "\u00a0"}
          </div>
        ))}
      </pre>
    </div>
  );
}

function TitleSlide({ onNext }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => { setTimeout(() => setVisible(true), 100); }, []);
  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", justifyContent: "center", padding: "60px 80px" }}>
      <div style={{ opacity: visible ? 1 : 0, transform: visible ? "none" : "translateY(20px)", transition: "all 0.6s ease" }}>
        <div style={{ color: "#f59e0b", fontSize: "12px", letterSpacing: "0.2em", textTransform: "uppercase", marginBottom: "24px", fontFamily: "system-ui" }}>
          A talk about mental models
        </div>
        <h1 style={{ fontSize: "clamp(36px, 5vw, 64px)", fontWeight: "800", lineHeight: "1.1", color: "#fafafa", margin: "0 0 20px", fontFamily: "system-ui" }}>
          The Code You<br />
          <span style={{ color: "#f59e0b" }}>Can't See</span>
        </h1>
        <p style={{ color: "#6b7280", fontSize: "18px", maxWidth: "520px", lineHeight: "1.6", margin: "0 0 48px", fontFamily: "system-ui" }}>
          Why procedural thinking makes problems invisible — and what it takes to finally see them.
        </p>
        <button onClick={onNext} style={{ background: "#f59e0b", color: "#0a0a0a", border: "none", padding: "14px 32px", fontSize: "14px", fontWeight: "700", letterSpacing: "0.05em", cursor: "pointer", borderRadius: "2px", fontFamily: "system-ui" }}>
          BEGIN →
        </button>
      </div>
    </div>
  );
}

function AfterSlide({ onNext }) {
  const [step, setStep] = useState(0);
  const steps = [
    { label: null, cue: "Read this. Take a moment." },
    { label: "Notice: no implementation details. Just products.", cue: "Each line reads like a noun. What you get, not what happens." },
    { label: "This entire orchestration fits in your head at once.", cue: "Now hold that feeling — we'll come back to it." },
  ];
  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", padding: "48px 64px", gap: "24px" }}>
      <div style={{ color: "#f59e0b", fontSize: "11px", letterSpacing: "0.2em", textTransform: "uppercase", fontFamily: "system-ui" }}>
        Start here — the after
      </div>
      <h2 style={{ fontSize: "28px", fontWeight: "700", color: "#fafafa", margin: 0, fontFamily: "system-ui" }}>
        Read this code. Don't analyze it yet.
      </h2>
      <div style={{ flex: 1, overflow: "auto" }}>
        <CodeBlock code={AFTER_CODE} />
      </div>
      <div style={{ background: "#111", border: "1px solid #1f1f1f", borderLeft: "3px solid #f59e0b", padding: "16px 20px", borderRadius: "2px" }}>
        <div style={{ color: "#fafafa", fontSize: "15px", fontFamily: "system-ui" }}>{steps[step].cue}</div>
        {steps[step].label && (
          <div style={{ color: "#6b7280", fontSize: "13px", marginTop: "6px", fontFamily: "system-ui" }}>{steps[step].label}</div>
        )}
      </div>
      <div style={{ display: "flex", gap: "12px" }}>
        {step < steps.length - 1
          ? <button onClick={() => setStep(s => s + 1)} style={{ background: "#1a1a1a", color: "#fafafa", border: "1px solid #333", padding: "10px 24px", fontSize: "13px", cursor: "pointer", borderRadius: "2px", fontFamily: "system-ui" }}>Next observation →</button>
          : <button onClick={onNext} style={{ background: "#f59e0b", color: "#0a0a0a", border: "none", padding: "10px 24px", fontSize: "13px", fontWeight: "700", cursor: "pointer", borderRadius: "2px", fontFamily: "system-ui" }}>Continue →</button>
        }
      </div>
    </div>
  );
}

const PLATO_CARDS = [
  {
    label: "The Trap",
    labelColor: "#f59e0b",
    body: "A wrong mental model doesn't give you wrong answers. It prevents certain questions from ever forming. The problem isn't that you misdiagnose it — it's that it never registers as a problem at all.",
    em: "questions from ever forming",
  },
  {
    label: "The Lens",
    labelColor: "#a78bfa",
    body: "A wrong mental model feels exactly like a right one from the inside. There's no internal signal that something is missing. This is why you couldn't explain it to the team — explanation operates inside their existing model.",
    em: "feels exactly like a right one from the inside",
  },
  {
    label: "What Actually Works",
    labelColor: "#10b981",
    body: "You can't describe sunlight to someone who's only ever seen shadows. You have to walk them out of the cave. That's why you showed them the before and after — not an argument, a demonstration.",
    em: "walk them out of the cave",
  },
];

function PlatoSlide({ onNext }) {
  const [revealed, setRevealed] = useState(false);
  const [cardIndex, setCardIndex] = useState(0);

  const card = PLATO_CARDS[cardIndex];
  const isLast = cardIndex === PLATO_CARDS.length - 1;
  const parts = card.body.split(card.em);

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", padding: "36px 56px", gap: "14px" }}>
      <div style={{ color: "#f59e0b", fontSize: "11px", letterSpacing: "0.2em", textTransform: "uppercase", fontFamily: "system-ui" }}>
        The mental model problem
      </div>
      <h2 style={{ fontSize: "26px", fontWeight: "700", color: "#fafafa", margin: 0, fontFamily: "system-ui" }}>
        Plato's Cave
      </h2>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px", flex: 1, minHeight: 0 }}>
        {/* Cave — contained, never overflows */}
        <div
          onClick={() => setRevealed(true)}
          style={{
            background: revealed ? "#0f1a0f" : "#0a0a0a",
            border: `1px solid ${revealed ? "#10b981" : "#1f1f1f"}`,
            borderRadius: "4px",
            cursor: revealed ? "default" : "pointer",
            transition: "all 0.6s",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: "10px",
            position: "relative",
            overflow: "hidden",
            minHeight: 0,
          }}>
          {!revealed && <div style={{ position: "absolute", inset: 0, background: "linear-gradient(to bottom, #0a0a0a 0%, #1a1a2e 100%)" }} />}
          {revealed && <div style={{ position: "absolute", inset: 0, background: "radial-gradient(ellipse at 50% 0%, rgba(245,158,11,0.18) 0%, transparent 70%)" }} />}
          <div style={{ position: "relative", textAlign: "center" }}>
            <div style={{ fontSize: "36px", marginBottom: "6px" }}>{revealed ? "☀️" : "🔦"}</div>
            <div style={{ color: revealed ? "#10b981" : "#6b7280", fontSize: "12px", fontFamily: "system-ui", transition: "color 0.6s" }}>
              {revealed ? "Sunlight — reality as it is" : "Click to step outside the cave"}
            </div>
          </div>
          <div style={{ display: "flex", gap: "6px", alignItems: "flex-end", position: "relative" }}>
            {[24, 32, 40].map((h, i) => (
              <div key={i} style={{ width: "16px", background: revealed ? "#10b981" : "#2a2a2a", height: `${h}px`, transition: "all 0.6s", opacity: revealed ? 1 : 0.35, borderRadius: "2px 2px 0 0" }} />
            ))}
          </div>
          <div style={{ color: revealed ? "#d4d4d4" : "#3b3b3b", fontSize: "12px", fontFamily: "system-ui", textAlign: "center", maxWidth: "180px", transition: "color 0.6s", position: "relative", lineHeight: "1.5" }}>
            {revealed
              ? "The prisoners didn't know they were in a cave. The cave was all they'd ever known."
              : "Shadows on the wall. The prisoners think this is all there is."}
          </div>
          {!revealed && (
            <div style={{ position: "relative", color: "#3b3b3b", fontSize: "10px", fontFamily: "system-ui", letterSpacing: "0.12em" }}>TAP TO REVEAL</div>
          )}
        </div>

        {/* Stepped cards */}
        <div style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
          {/* Progress pips */}
          <div style={{ display: "flex", gap: "6px", marginBottom: "10px" }}>
            {PLATO_CARDS.map((c, i) => (
              <div key={i} style={{ height: "2px", flex: 1, background: i <= cardIndex ? c.labelColor : "#1f1f1f", borderRadius: "1px", transition: "background 0.3s", cursor: "pointer" }} onClick={() => setCardIndex(i)} />
            ))}
          </div>

          {/* Card */}
          <div
            key={cardIndex}
            style={{
              flex: 1,
              background: "#0a0a0a",
              border: `1px solid ${card.labelColor}33`,
              borderLeft: `3px solid ${card.labelColor}`,
              borderRadius: "4px",
              padding: "24px",
              display: "flex",
              flexDirection: "column",
              justifyContent: "center",
              gap: "12px",
              animation: "fadeIn 0.3s ease",
              minHeight: 0,
            }}>
            <div style={{ color: card.labelColor, fontSize: "11px", letterSpacing: "0.18em", textTransform: "uppercase", fontFamily: "system-ui" }}>
              {card.label}
            </div>
            <p style={{ color: "#d4d4d4", fontSize: "14px", lineHeight: "1.7", margin: 0, fontFamily: "system-ui" }}>
              {parts[0]}<em style={{ color: "#fafafa" }}>{card.em}</em>{parts[1]}
            </p>
          </div>

          {/* Nav */}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "10px" }}>
            <button
              onClick={() => setCardIndex(i => Math.max(0, i - 1))}
              disabled={cardIndex === 0}
              style={{ background: "transparent", color: cardIndex === 0 ? "#2a2a2a" : "#6b7280", border: `1px solid ${cardIndex === 0 ? "#1a1a1a" : "#333"}`, padding: "7px 14px", fontSize: "12px", cursor: cardIndex === 0 ? "default" : "pointer", borderRadius: "2px", fontFamily: "system-ui" }}>
              ← Back
            </button>
            <span style={{ color: "#3b3b3b", fontSize: "11px", fontFamily: "system-ui" }}>{cardIndex + 1} / {PLATO_CARDS.length}</span>
            {!isLast
              ? <button onClick={() => setCardIndex(i => i + 1)} style={{ background: "#1a1a1a", color: "#fafafa", border: "1px solid #333", padding: "7px 14px", fontSize: "12px", cursor: "pointer", borderRadius: "2px", fontFamily: "system-ui" }}>Next →</button>
              : <button onClick={onNext} style={{ background: "#f59e0b", color: "#0a0a0a", border: "none", padding: "7px 14px", fontSize: "12px", fontWeight: "700", cursor: "pointer", borderRadius: "2px", fontFamily: "system-ui" }}>Show me the lens →</button>
            }
          </div>
        </div>
      </div>
    </div>
  );
}

function NamingSlide({ onNext }) {
  const [activeTier, setActiveTier] = useState(null);
  const [allSeen, setAllSeen] = useState(false);
  const seen = useRef(new Set());

  const handleTier = (i) => {
    setActiveTier(i);
    seen.current.add(i);
    if (seen.current.size === 3) setAllSeen(true);
  };

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", padding: "48px 64px", gap: "24px" }}>
      <div style={{ color: "#f59e0b", fontSize: "11px", letterSpacing: "0.2em", textTransform: "uppercase", fontFamily: "system-ui" }}>
        The naming lens
      </div>
      <h2 style={{ fontSize: "28px", fontWeight: "700", color: "#fafafa", margin: 0, fontFamily: "system-ui" }}>
        Three ways to name the same thing
      </h2>
      <p style={{ color: "#6b7280", fontSize: "14px", margin: 0, fontFamily: "system-ui" }}>
        All three produce the same compressed backup path. Click each to see what the name reveals — or hides.
      </p>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "12px" }}>
        {NAMING_TIERS.map((t, i) => (
          <div
            key={i}
            onClick={() => handleTier(i)}
            style={{ background: activeTier === i ? "#111" : "#0a0a0a", border: `1px solid ${activeTier === i ? t.color : "#1f1f1f"}`, borderRadius: "4px", padding: "20px", cursor: "pointer", transition: "all 0.3s" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "10px" }}>
              <span style={{ color: t.color, fontSize: "16px", fontWeight: "700" }}>{t.icon}</span>
              <span style={{ color: "#6b7280", fontSize: "11px", letterSpacing: "0.15em", textTransform: "uppercase", fontFamily: "system-ui" }}>{t.tier}</span>
            </div>
            <div style={{ color: "#d4d4d4", fontSize: "13px", marginBottom: "8px", fontFamily: "system-ui" }}>{t.label}</div>
            <pre style={{ margin: "0 0 0", padding: "10px 14px", background: "#0a0a0a", borderRadius: "2px", fontSize: "12px", fontFamily: "'JetBrains Mono', monospace", color: t.color, border: `1px solid ${t.color}22`, overflowX: "auto" }}>{t.code}</pre>
          </div>
        ))}
      </div>

      {activeTier !== null && (
        <div style={{ background: "#111", border: `1px solid ${NAMING_TIERS[activeTier].color}44`, borderLeft: `3px solid ${NAMING_TIERS[activeTier].color}`, padding: "16px 20px", borderRadius: "2px", transition: "all 0.3s" }}>
          <p style={{ color: "#d4d4d4", fontSize: "14px", lineHeight: "1.65", margin: 0, fontFamily: "system-ui" }}>
            {NAMING_TIERS[activeTier].problem}
          </p>
        </div>
      )}

      {!activeTier && activeTier !== 0 && (
        <div style={{ color: "#4b4b4b", fontSize: "13px", fontFamily: "system-ui" }}>← Click a tier to explore it</div>
      )}

      {allSeen && (
        <button onClick={onNext} style={{ alignSelf: "flex-start", background: "#f59e0b", color: "#0a0a0a", border: "none", padding: "10px 24px", fontSize: "13px", fontWeight: "700", cursor: "pointer", borderRadius: "2px", fontFamily: "system-ui" }}>
          Now see where it came from →
        </button>
      )}
    </div>
  );
}

function BeforeSlide({ onNext }) {
  const [openSection, setOpenSection] = useState(0);
  const [revealed, setRevealed] = useState(false);

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", padding: "36px 56px", gap: "16px" }}>
      <div style={{ color: "#ef4444", fontSize: "11px", letterSpacing: "0.2em", textTransform: "uppercase", fontFamily: "system-ui" }}>
        Now — the before
      </div>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between" }}>
        <h2 style={{ fontSize: "26px", fontWeight: "700", color: "#fafafa", margin: 0, fontFamily: "system-ui" }}>
          The same logic. Different mental model.
        </h2>
        <span style={{ color: "#4b4b4b", fontSize: "12px", fontFamily: "system-ui" }}>300+ lines — all in one method</span>
      </div>

      {/* Accordion */}
      <div style={{ flex: 1, overflow: "auto", display: "flex", flexDirection: "column", gap: "2px" }}>
        {BEFORE_SECTIONS.map((section, i) => {
          const isOpen = openSection === i;
          return (
            <div key={i} style={{ border: `1px solid ${isOpen ? "#ef444444" : "#1f1f1f"}`, borderRadius: "3px", overflow: "hidden", transition: "border-color 0.2s" }}>
              <button
                onClick={() => setOpenSection(isOpen ? null : i)}
                style={{ width: "100%", display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 16px", background: isOpen ? "#140a0a" : "#0a0a0a", border: "none", cursor: "pointer", textAlign: "left", transition: "background 0.2s" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                  <span style={{ color: "#ef444466", fontSize: "10px", fontFamily: "monospace", minWidth: "16px" }}>{String(i + 1).padStart(2, "0")}</span>
                  <span style={{ color: isOpen ? "#fca5a5" : "#6b7280", fontSize: "12px", fontFamily: "system-ui", letterSpacing: "0.05em", transition: "color 0.2s" }}>{section.label}</span>
                </div>
                <span style={{ color: "#ef444466", fontSize: "12px" }}>{isOpen ? "▲" : "▼"}</span>
              </button>
              {isOpen && (
                <div style={{ animation: "fadeIn 0.2s ease" }}>
                  <pre style={{ margin: 0, padding: "16px 20px", background: "#0a0a0a", fontFamily: "'JetBrains Mono', monospace", fontSize: "11.5px", lineHeight: "1.7", color: "#d4d4d4", overflowX: "auto", textAlign: "left", borderTop: "1px solid #1f1f1f" }}>
                    {section.lines}
                  </pre>
                </div>
              )}
            </div>
          );
        })}

        {/* Hidden reveal */}
        <div style={{ marginTop: "8px", padding: "14px 16px", background: "#0d0d0d", border: "1px solid #1f1f1f", borderRadius: "3px" }}>
          {!revealed ? (
            <button
              onClick={() => setRevealed(true)}
              style={{ background: "transparent", color: "#f59e0b", border: "1px solid #f59e0b33", padding: "7px 14px", fontSize: "12px", cursor: "pointer", borderRadius: "2px", fontFamily: "system-ui" }}>
              What did the team hear when I said "90% is unnecessary"? →
            </button>
          ) : (
            <div style={{ animation: "fadeIn 0.4s ease" }}>
              <div style={{ color: "#ef4444", fontSize: "10px", letterSpacing: "0.18em", textTransform: "uppercase", marginBottom: "10px", fontFamily: "system-ui" }}>What they heard</div>
              <p style={{ color: "#fca5a5", fontSize: "14px", fontWeight: "600", margin: "0 0 8px", fontFamily: "system-ui" }}>"Throw away working code."</p>
              <p style={{ color: "#9ca3af", fontSize: "13px", lineHeight: "1.6", margin: "0 0 8px", fontFamily: "system-ui" }}>
                To a procedural thinker, code volume <em>is</em> progress. Deletion is loss. Their model has no category for "this code makes everything worse by existing."
              </p>
              <p style={{ color: "#d4d4d4", fontSize: "13px", lineHeight: "1.6", margin: 0, fontFamily: "system-ui" }}>
                What actually happened: reliability ↑ composability ↑ reusability ↑ testability ↑ debuggability ↑ readability ↑ stability ↑ — with 90% less code.
              </p>
            </div>
          )}
        </div>
      </div>

      <button onClick={onNext} style={{ alignSelf: "flex-start", background: "#f59e0b", color: "#0a0a0a", border: "none", padding: "10px 24px", fontSize: "13px", fontWeight: "700", cursor: "pointer", borderRadius: "2px", fontFamily: "system-ui" }}>
        See the contrast →
      </button>
    </div>
  );
}

function ContrastSlide({ onNext }) {
  const pairs = [
    { before: "compress_sqlite_release_old_backup(sqlite_path)", after: "compressed_backup_path  +  backup" },
    { before: "prune_oldest_release_old_backup_for(new_backup_path)", after: "prune_old_archives" },
    { before: "commit_lines_to_changelog(commits_output)", after: "formatted_commits" },
    { before: "git_rev_parse(ref) / git_log_range(range)", after: "GitRepo#rev_parse  /  #head_sha" },
    { before: "release_old_file_key(file_name)", after: "Backup#key  (self is the file)" },
    { before: "snapshot_release_old_files", after: "Database.discover  →  [Database]" },
  ];

  const [hoveredRow, setHoveredRow] = useState(null);

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", padding: "48px 64px", gap: "20px" }}>
      <div style={{ color: "#f59e0b", fontSize: "11px", letterSpacing: "0.2em", textTransform: "uppercase", fontFamily: "system-ui" }}>
        Side by side
      </div>
      <h2 style={{ fontSize: "28px", fontWeight: "700", color: "#fafafa", margin: 0, fontFamily: "system-ui" }}>
        The arguments became the objects
      </h2>

      <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: "2px" }}>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "2px", marginBottom: "4px" }}>
          <div style={{ color: "#ef4444", fontSize: "11px", letterSpacing: "0.15em", textTransform: "uppercase", padding: "0 16px", fontFamily: "system-ui", textAlign: "left" }}>makev4.rb — verb / procedure</div>
          <div style={{ color: "#10b981", fontSize: "11px", letterSpacing: "0.15em", textTransform: "uppercase", padding: "0 16px", fontFamily: "system-ui", textAlign: "left" }}>remake/ — product / noun</div>
        </div>
        {pairs.map((pair, i) => (
          <div
            key={i}
            onMouseEnter={() => setHoveredRow(i)}
            onMouseLeave={() => setHoveredRow(null)}
            style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "2px" }}>
            <div style={{ background: hoveredRow === i ? "#1a0f0f" : "#0a0a0a", border: `1px solid ${hoveredRow === i ? "#ef444433" : "#1f1f1f"}`, padding: "10px 16px", borderRadius: "2px", fontFamily: "'JetBrains Mono', monospace", fontSize: "12px", color: "#9ca3af", transition: "all 0.2s", textAlign: "left" }}>
              {pair.before}
            </div>
            <div style={{ background: hoveredRow === i ? "#0a1a0f" : "#0a0a0a", border: `1px solid ${hoveredRow === i ? "#10b98133" : "#1f1f1f"}`, padding: "10px 16px", borderRadius: "2px", fontFamily: "'JetBrains Mono', monospace", fontSize: "12px", color: "#10b981", transition: "all 0.2s", textAlign: "left" }}>
              {pair.after}
            </div>
          </div>
        ))}
      </div>

      <div style={{ background: "#111", border: "1px solid #f59e0b33", borderLeft: "3px solid #f59e0b", padding: "14px 18px", borderRadius: "2px" }}>
        <p style={{ color: "#d4d4d4", fontSize: "13px", lineHeight: "1.6", margin: 0, fontFamily: "system-ui" }}>
          Every argument that was threaded through a helper became a <code style={{ color: "#f59e0b", fontFamily: "monospace" }}>self</code>. The subject dropped from the name. The noun dropped from the signature. The value earned a return-value name instead of a local temp.
        </p>
      </div>

      <button onClick={onNext} style={{ alignSelf: "flex-start", background: "#f59e0b", color: "#0a0a0a", border: "none", padding: "10px 24px", fontSize: "13px", fontWeight: "700", cursor: "pointer", borderRadius: "2px", fontFamily: "system-ui" }}>
        The takeaway →
      </button>
    </div>
  );
}

function InsightSlide({ onRestart }) {
  const [unlocked, setUnlocked] = useState(false);
  const insights = [
    { title: "The lens determines what's visible", body: "A procedural mental model has no category for 'this code makes everything worse by existing.' The problem isn't that it gives wrong answers — it's that it prevents certain questions from forming at all." },
    { title: "A class named after a verb can only hold verb-phrases", body: "MakeV4 is a procedure wearing a class costume. It has no content to be the subject of anything, so every method must name its own subject and receive it as an argument. The class boundary was drawn around a procedure, not a concept." },
    { title: "The shift you can't explain — only show", body: "You couldn't argue the team into seeing it. Explanation operates inside their existing model. The before/after had to walk them out of the cave. That's not a failure of communication — it's the nature of a mental model shift." },
    { title: "Less code, more capability", body: "Deletion isn't loss when the structure was the problem. Reliability, composability, reusability, testability, debuggability, readability, stability — all improved. 90% less code, and the 10% that remained could do more." },
  ];

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", padding: "48px 64px", gap: "24px" }}>
      <div style={{ color: "#10b981", fontSize: "11px", letterSpacing: "0.2em", textTransform: "uppercase", fontFamily: "system-ui" }}>
        The takeaway
      </div>
      <h2 style={{ fontSize: "28px", fontWeight: "700", color: "#fafafa", margin: 0, fontFamily: "system-ui" }}>
        What this is really about
      </h2>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px", flex: 1 }}>
        {insights.map((ins, i) => (
          <div key={i} style={{ background: "#0a0a0a", border: "1px solid #1f1f1f", borderRadius: "4px", padding: "20px" }}>
            <div style={{ color: "#f59e0b", fontSize: "12px", fontWeight: "600", marginBottom: "10px", fontFamily: "system-ui" }}>{ins.title}</div>
            <p style={{ color: "#9ca3af", fontSize: "13px", lineHeight: "1.65", margin: 0, fontFamily: "system-ui" }}>{ins.body}</p>
          </div>
        ))}
      </div>

      <div>
        <button
          onClick={() => setUnlocked(!unlocked)}
          style={{ background: "transparent", color: "#4b4b4b", border: "1px solid #1f1f1f", padding: "8px 16px", fontSize: "12px", cursor: "pointer", borderRadius: "2px", fontFamily: "system-ui", marginBottom: unlocked ? "12px" : 0 }}>
          {unlocked ? "▼ The one-line version" : "▶ The one-line version"}
        </button>
        {unlocked && (
          <div style={{ background: "#111", border: "1px solid #f59e0b33", borderLeft: "3px solid #f59e0b", padding: "16px 20px", borderRadius: "2px" }}>
            <p style={{ color: "#fafafa", fontSize: "15px", lineHeight: "1.6", margin: 0, fontFamily: "system-ui", fontStyle: "italic" }}>
              "Name a query after the value it returns. On a class that names a concept, a command is one verb — because <code style={{ color: "#f59e0b" }}>self</code> is the noun. The moment you need a second word, it's pointing at where the logic actually wants to live."
            </p>
          </div>
        )}
      </div>

      <button onClick={onRestart} style={{ alignSelf: "flex-start", background: "#1a1a1a", color: "#fafafa", border: "1px solid #333", padding: "10px 24px", fontSize: "13px", cursor: "pointer", borderRadius: "2px", fontFamily: "system-ui" }}>
        ↺ Start over
      </button>
    </div>
  );
}

export default function App() {
  const [slideIndex, setSlideIndex] = useState(0);

  const next = () => setSlideIndex(i => Math.min(i + 1, SLIDES.length - 1));
  const restart = () => setSlideIndex(0);

  const components = {
    TitleSlide: <TitleSlide onNext={next} />,
    AfterSlide: <AfterSlide onNext={next} />,
    PlatoSlide: <PlatoSlide onNext={next} />,
    NamingSlide: <NamingSlide onNext={next} />,
    BeforeSlide: <BeforeSlide onNext={next} />,
    ContrastSlide: <ContrastSlide onNext={next} />,
    InsightSlide: <InsightSlide onRestart={restart} />,
  };

  return (
    <div style={{ background: "#0d0d0d", minHeight: "100vh", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "16px" }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500&display=swap');
        * { box-sizing: border-box; }
        ::-webkit-scrollbar { width: 4px; height: 4px; }
        ::-webkit-scrollbar-track { background: #0a0a0a; }
        ::-webkit-scrollbar-thumb { background: #333; border-radius: 2px; }
        @keyframes fadeIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
      `}</style>

      {/* Progress bar */}
      <div style={{ width: "100%", maxWidth: "900px", display: "flex", gap: "4px", marginBottom: "12px" }}>
        {SLIDES.map((_, i) => (
          <div key={i} style={{ flex: 1, height: "2px", background: i <= slideIndex ? "#f59e0b" : "#1f1f1f", borderRadius: "1px", transition: "background 0.3s" }} />
        ))}
      </div>

      {/* Main card */}
      <div style={{ width: "100%", maxWidth: "900px", height: "580px", background: "#0d0d0d", border: "1px solid #1f1f1f", borderRadius: "4px", overflow: "hidden", position: "relative" }}>
        <div key={slideIndex} style={{ height: "100%", animation: "fadeIn 0.35s ease" }}>
          {components[SLIDES[slideIndex].component]}
        </div>
      </div>

      {/* Slide counter */}
      <div style={{ marginTop: "12px", color: "#333", fontSize: "11px", fontFamily: "system-ui", letterSpacing: "0.1em" }}>
        {slideIndex + 1} / {SLIDES.length}
      </div>
    </div>
  );
}
