"""Khy OS Python launcher package.

__version__ is resolved DYNAMICALLY — never hard-code a literal here.
core/scripts/ci/check-version-sync.js rejects any `__version__ = "x.y.z"` literal
(it would silently reintroduce version drift), and publish-dual.sh normalizes
this line back to `__version__ = _detect_version()` on every release.
"""


def _source_pyproject_version():
    """Read [project] version from the nearest ancestor pyproject.toml."""
    try:
        import re
        from pathlib import Path

        here = Path(__file__).resolve()
        for anc in here.parents:
            candidate = anc / "pyproject.toml"
            if not candidate.is_file():
                continue
            text = candidate.read_text(encoding="utf-8")
            # Only match the version field inside the [project] section.
            section = re.search(
                r"^\[project\]\s*$(.*?)(?=^\[|\Z)",
                text,
                re.MULTILINE | re.DOTALL,
            )
            if section:
                match = re.search(
                    r'^version\s*=\s*"([^"]+)"',
                    section.group(1),
                    re.MULTILINE,
                )
                if match:
                    return match.group(1)
    except Exception:
        pass
    return None


def _is_source_checkout():
    """True when running from a source tree (pyproject + backend/terminal present)."""
    try:
        from pathlib import Path

        here = Path(__file__).resolve()
        for anc in here.parents:
            if (anc / "pyproject.toml").is_file() and (
                (anc / ".git").exists()
                or (anc / "core" / "runtime" / "node" / "backend").is_dir()
                or (anc / "terminal" / "bin" / "khy.js").is_file()
            ):
                return True
    except Exception:
        pass
    return False


def _detect_version():
    """Resolve the package version from installed metadata, falling back to
    the repo-root pyproject.toml [project] version when running from a
    source checkout (single source of truth)."""
    # Source checkout wins: it is the authoritative editable tree even when an
    # older wheel happens to be installed side-by-side in the same Python env.
    if _is_source_checkout():
        version = _source_pyproject_version()
        if version:
            return version

    # Installed distribution metadata (pip install khy-os).
    from importlib.metadata import PackageNotFoundError, version as _dist_version

    try:
        return _dist_version("khy-os")
    except PackageNotFoundError:
        pass

    version = _source_pyproject_version()
    return version if version else "0.0.0+unknown"


__version__ = _detect_version()
