
module.exports = function(grunt) {
	// 讀取 twmap4/config.ini，支援 MANIFEST_ENV 環境變數切換環境
	const fs = require('fs');
	const ini = require('ini');
	const iniPath = 'twmap4/config.ini';
	const iniContent = fs.existsSync(iniPath) ? fs.readFileSync(iniPath, 'utf-8') : '';
	const iniData = iniContent ? ini.parse(iniContent) : {};
	const env = process.env.MANIFEST_ENV || iniData.env?.default || 'prod';
	const cfg = { ...iniData.manifest, ...(iniData.env?.[env] || {}) };

	grunt.initConfig({
		//copy: {
		//  generated: {
		//files: [
		//    { cwd: 'twmap_gen/', src: ['**'], dest: 'dist/twmap_gen',expand: true },
		//{ cwd: 'twmap3/', src: ['**'], dest: 'dist/twmap3',expand: true } 
		//]
		//  },
		//},
		uglify: {
			options: {
				mangle: {
					reserved: ['jQuery', 'Backbone']
				},
				compress: false,
				output: { beautify: true }
			}
		},
		clean: {
			files: [
				'dist/twmap_gen/js/main.*.js',
				'dist/twmap_gen/css/main.css',
				'dist/twmap3/js/vender.*.js',
				'dist/twmap3/css/twmap3.css'
			]
		},
		rsync: {
			options: {
				args: ["-av"],
				exclude: [".git*","*.scss","node_modules","tests"],
				recursive: true
			},
			generated: {
				options: {
					src: ['twmap_gen','twmap3'], 
					dest: 'dist/'
				}
			},
			twmap4: {
				options: {
					src: ['twmap4'],
					dest: 'dist/'
				}
			}
		},
		filerev: {
			options: {
				encoding: 'utf8',
				algorithm: 'md5',
				length: 20
			},
			source: {
				files: [{
					src: [
						'dist/twmap_gen/js/twmap.js',
						'dist/twmap_gen/css/main.css',
						'dist/twmap3/js/vender.js',
						'dist/twmap3/css/twmap3.css'
					]
				}]
			}
		},
		pkg: grunt.file.readJSON('package.json'),
		// uglify: {
		//     options: {
		//        banner: '/*! <%= pkg.name %> - v<%= pkg.version %> - ' +
		//         '<%= grunt.template.today("yyyy-mm-dd") %> \n' + grunt.file.read('buddha.txt') + '\n*/'
		//     }
		//},
		useminPrepare: {
			'html-twmap':{
				src:  ['twmap_gen/pages/header.html', 'twmap_gen/pages/main.html' ],
				options: {
					dest: 'dist/twmap_gen',
					root: 'twmap_gen',
					type: 'html'
				}
			},
			'html-twmap3': {
				src:  ['twmap3/index.php' ],
				options: {
					dest: 'dist/twmap3',
					root: 'twmap3',
					type: 'html'
				}
			}
		},
		usemin: {
			html: ['dist/twmap_gen/pages/header.html','dist/twmap_gen/pages/main.html', 'dist/twmap3/index.php' ],
			options: {
				assetsDirs: ['dist/twmap_gen', 'dist/twmap3']
			}
		},
		jshint: {
			all: [ 'twmap3/js/main.js', 'twmap3/js/functions.js', 'twmap_gen/js/twmap.js' ]
		},
		phplint: {
			options: {
				swapPath: '/tmp'
			},
			all: [ 'twmap3/**/*.php', 'twmap_gen/**/*.php', 'twmap4/**/*.php' ]
		},
		'string-replace': {
			manifest: {
				files: { 'dist/twmap4/manifest.json': 'twmap4/manifest.template.json' },
				options: {
					replacements: [
						{ pattern: /\{\{NAME_SUFFIX\}\}/g, replacement: cfg.name_suffix || '' },
						{ pattern: /\{\{SHORT_SUFFIX\}\}/g, replacement: cfg.short_suffix || '' },
						{ pattern: /\{\{DESC_SUFFIX\}\}/g, replacement: cfg.desc_suffix || '' },
						{ pattern: /\{\{ICON_SUFFIX\}\}/g, replacement: cfg.icon_suffix || '' }
					]
				}
			}
		}
	});

	grunt.loadNpmTasks('grunt-usemin');
	//grunt.loadNpmTasks('grunt-contrib-copy');
	grunt.loadNpmTasks('grunt-rsync');
	grunt.loadNpmTasks('grunt-contrib-cssmin');
	grunt.loadNpmTasks('grunt-contrib-uglify');
	grunt.loadNpmTasks('grunt-contrib-concat');
	grunt.loadNpmTasks('grunt-filerev');
	grunt.loadNpmTasks('grunt-contrib-jshint');
	grunt.loadNpmTasks('grunt-phplint');
	grunt.loadNpmTasks('grunt-contrib-clean');
	grunt.loadNpmTasks('grunt-string-replace');

	grunt.registerTask('default', [
		'clean',
		'jshint',
		'phplint',
		'rsync:generated',
		'rsync:twmap4',
		'useminPrepare',
		'concat',
		'uglify',
		'cssmin',
		'filerev',
		'usemin',
	]);

	grunt.registerTask('twmap4-dist', [
		'rsync:twmap4',
		'string-replace:manifest'
	]);

	// 完整建置 + dev manifest（開發環境部署用）
	grunt.registerTask('full-build:dev', [
		'clean',
		'jshint',
		'phplint',
		'rsync:generated',
		'rsync:twmap4',
		'string-replace:manifest',
		'useminPrepare',
		'concat',
		'uglify',
		'cssmin',
		'filerev',
		'usemin',
	]);

	// 完整建置 + prod manifest（正式環境部署用）
	grunt.registerTask('full-build:prod', [
		'clean',
		'jshint',
		'phplint',
		'rsync:generated',
		'rsync:twmap4',
		'string-replace:manifest',
		'useminPrepare',
		'concat',
		'uglify',
		'cssmin',
		'filerev',
		'usemin',
	]);
};