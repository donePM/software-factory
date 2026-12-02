// A PHP library with PHPUnit, PHP-CS-Fixer, Psalm, its own composer script, and a .php-version file.
export const phpLibrary: Record<string, string> = {
  'composer.json': '{"require":{"php":">=8.2"},"require-dev":{"phpunit/phpunit":"^11.0"},"scripts":{"lint":"phpcs src"}}',
  '.php-version': '8.4\n',
  '.php-cs-fixer.dist.php': '',
  'psalm.xml': '',
  'src/Lib.php': '',
}
