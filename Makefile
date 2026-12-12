# machine_code — acceptance gates. Runner-owned and immutable.
.PHONY: build test clean

# Build the TypeScript CLI and keep dist/cli.js executable.
build:
	npm run build

test:
	npm test

clean:
	rm -rf dist