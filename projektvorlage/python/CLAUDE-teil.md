
## Commands

- Alle Tests: `pytest`
- Ein einzelner: `pytest atoms/<kategorie>/<name>/main_test.py`

Ein neues Atom: `mkdir -p atoms/<kategorie> && cp -r atoms/_template/example atoms/<kategorie>/<name>`
Ein neues Feature: `cp -r features/_template features/<name>`

Importe: **im selben Ordner relativ** (`from .main import run`, `from .models import X`),
damit eine Kopie sich selbst testet und nicht die Vorlage. **Zwischen Ordnern absolut**
(`from atoms.<kategorie>.<name>.main import run`), ermoeglicht durch `pythonpath = ["."]`
in `pyproject.toml`. Keine `__init__.py`.
