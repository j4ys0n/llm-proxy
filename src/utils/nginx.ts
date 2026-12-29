import { exec, execFile } from 'child_process'
import { readFile, writeFile } from 'fs-extra'
import { join } from 'path'
import { promisify } from 'util'
import { log } from './general'

const execAsync = promisify(exec)

export interface NginxResponse {
  success: boolean
  message?: string
}

export interface NginxConfigResponse {
  success: boolean
  config: string
  message?: string
}

const CONFIG_TEMPLATE_PATH = join(__dirname, '../static/nginx-server-template.conf')

export class NginxManager {
  private configPath: string
  // private domains: string[]

  constructor(configPath: string = '/etc/nginx/conf.d/server.conf', domains: string[] = []) {
    this.configPath = configPath
    // this.domains = domains
  }

  async start(): Promise<NginxResponse> {
    let message: string | undefined
    let success = false
    try {
      await execAsync('nginx')
      message = 'Nginx started successfully.'
      success = true
      log('info', message)
    } catch (error) {
      log('error', 'Failed to start Nginx:', error)
      message = error != null ? ((error as any).message ?? 'Error') : 'Unknown error'
    }
    return { success, message }
  }

  async reload(): Promise<NginxResponse> {
    let message: string | undefined
    let success = false
    try {
      await execAsync('nginx -s reload')
      message = 'Nginx configuration reloaded successfully.'
      success = true
      log('info', message)
    } catch (error) {
      log('error', 'Failed to reload Nginx.', error)
      message = error != null ? ((error as any).message ?? 'Error') : 'Unknown error'
    }
    return { success, message }
  }

  async updateConfig(newConfig: string): Promise<NginxResponse> {
    return this.putFile(this.configPath, newConfig)
  }

  async writeDefaultTemplate(domain: string, cidrGroups: string[]): Promise<NginxResponse> {
    if (
      !/^[a-z0-9.-]+$/i.test(domain) ||
      cidrGroups.some((g) => typeof g !== 'string' || !/^[a-f0-9:.]+(\/\d+)?$/i.test(g))
    )
      return { success: false, message: 'Invalid domain or CIDR' }
    const templateContent = await readFile(CONFIG_TEMPLATE_PATH, 'utf-8')
    const allowedIPs = cidrGroups.map((g) => `    allow ${g};\n`).reduce((acc, curr) => acc + curr, '')
    const content = templateContent.replace(/{{domainName}}/g, domain).replace(/{{allowedIPs}}/g, allowedIPs)
    return this.putFile(this.configPath, content)
  }

  async getConfig(): Promise<NginxConfigResponse> {
    return this.getFile(this.configPath)
  }

  async getTemplate(): Promise<NginxConfigResponse> {
    return this.getFile(CONFIG_TEMPLATE_PATH)
  }

  async putFile(path: string, content: string): Promise<NginxResponse> {
    let message: string | undefined
    let success = false
    try {
      await writeFile(path, content)
      message = 'Nginx configuration updated.'
      success = true
      log('info', message)
      await this.reload()
    } catch (error) {
      log('error', `Failed to update Nginx configuration. ${path}`, error)
      message = error != null ? ((error as any).message ?? 'Error') : 'Unknown error'
    }
    return { success, message }
  }

  private async getFile(path: string): Promise<NginxConfigResponse> {
    let config: string = ''
    let message: string | undefined
    let success = false
    try {
      config = await readFile(path, 'utf-8')
      success = true
    } catch (error) {
      log('error', `Failed to read configuration file. ${path}`, error)
      message = error != null ? ((error as any).message ?? 'Error') : 'Unknown error'
    }
    return { success, config, message }
  }

  async obtainCertificates(domains: string[] = [], cloudflare?: boolean): Promise<NginxResponse> {
    if (!domains.length || domains.some((d) => typeof d !== 'string' || !/^(\*\.)?[a-z0-9.-]+$/i.test(d)))
      return { success: false, message: 'Invalid domain list' }
    let message: string | undefined
    let success = false
    const args = ['certonly', '-n', '--email', process.env.CERTBOT_EMAIL || 'email@email.com', '--agree-tos']
    if (cloudflare) args.push('--dns-cloudflare', '--dns-cloudflare-credentials', '/opt/cloudflare/credentials')
    for (const domain of domains) args.push('-d', domain)
    try {
      await promisify(execFile)('certbot', [...args, '--preferred-challenges', 'dns-01'])
      message = 'Certificates obtained successfully.'
      success = true
      log('info', message)
    } catch (error) {
      log('error', 'Failed to obtain certificates.', error)
      message = error != null ? ((error as any).message ?? 'Error') : 'Unknown error'
    }
    return { success, message }
  }

  async renewCertificates(): Promise<NginxResponse> {
    let message: string | undefined
    let success = false
    const command = 'certbot renew'
    try {
      await execAsync(command)
      message = 'Certificates renewed successfully.'
      success = true
      log('info', message)
    } catch (error) {
      log('error', 'Failed to renew certificates.', error)
      message = error != null ? ((error as any).message ?? 'Error') : 'Unknown error'
    }
    return { success, message }
  }
}
