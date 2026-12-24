/* eslint-env node */
require('@rushstack/eslint-patch/modern-module-resolution');

module.exports = {
	root: true,
	extends: [
		'plugin:vue/vue3-essential',
		'plugin:vuetify/recommended',
		'eslint:recommended',
		'airbnb-base',
		'@vue/eslint-config-prettier'
	],
	parserOptions: {
		ecmaVersion: 'latest'
	},
	settings: {
		'import/resolver': {
			'eslint-import-resolver-custom-alias': {
				alias: {
					'@': './src'
				},
				extensions: ['.js', '.vue']
			},
			// pinia などの exports フィールドのみを持つパッケージは
			// custom-alias が内部で使う古い node リゾルバでは解決できないため、
			// exports 対応の node リゾルバをフォールバックとして併用する
			node: {
				extensions: ['.mjs', '.js', '.json', '.node', '.vue']
			}
		}
	},
	rules: {
		'import/no-extraneous-dependencies': ['warn', { packageDir: './' }]
	},
	overrides: [
		{
			// 手元や CI で実行する Node.js のスクリプトとテスト
			files: ['scripts/**/*.mjs', 'tests/**/*.mjs'],
			env: { node: true, browser: false, es2021: true },
			rules: {
				// 実行結果を標準出力に出すのが役目のため
				'no-console': 'off',
				// Node.js の ESM は相対パスの import に拡張子が必須
				'import/extensions': ['error', 'ignorePackages']
			}
		},
		{
			// Cloudflare Pages Functions（Workers ランタイム）
			files: ['functions/**/*.js'],
			env: { worker: true, browser: false },
			rules: {
				// Workers のログは console で出す
				'no-console': 'off',
				// テストで Node.js から直接読み込むため
				'import/extensions': ['error', 'ignorePackages']
			}
		}
	]
};
