export function clickOutside(node) {
    
  const handleClick = event => {
    if (node && !node.contains(event.target) && !event.defaultPrevented) {
      node.dispatchEvent(
        new CustomEvent('click_outside', node)
      )
    }
  }

  document.addEventListener('click', handleClick, true);
  
  return {
    destroy() {
      document.removeEventListener('click', handleClick, true);
    }
  }
}

export function validate_url(url) {
  return url
    .replace(/\s+/g, '-')
    .replace(/[^0-9a-z\-._]/gi, '')
    .toLowerCase()
}
